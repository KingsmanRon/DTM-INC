// Called only by the local acceptance runner after real staff and doctor login.
// The fixture database, credentials and signed Storage URLs are all local.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";

export async function checkClinicalUi({ ctx, sql, evidence, revision }) {
  const before = revision === "before";
  const directory = `${evidence}/${revision}`;
  await mkdir(directory, { recursive: true });
  const staff = ctx.staff.page;
  const doctor = ctx.doctor.page;
  const patient = sql("select p.id from public.patients p join public.patient_documents d on d.patient_id=p.id where p.status='active' and not public.patient_is_minor(p.is_minor,p.date_of_birth,current_date) and d.archived_at is null order by p.file_number limit 1");
  const errors = [];
  for (const page of [staff, doctor]) page.on("pageerror", e => errors.push(e.message));
  async function capture(page, name, heading, width) {
    await page.getByRole("heading", { name: heading, exact: true }).first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    if (!before) assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + " overflows");
    await page.screenshot({ path: `${directory}/${name}-${width}.png`, fullPage: true });
  }

  for (const width of [1440, 768, 390]) {
    for (const page of [staff, doctor]) await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const [role, page] of [["staff", staff], ["doctor", doctor]]) {
      await page.goto("/messages");
      await capture(page, "messages-" + role, "Messages", width);
      if (!before) {
        assert.equal(await page.getByRole("link", { name: "Campaign approvals" }).count(), role === "doctor" ? 1 : 0);
        assert.equal(await page.locator("#sms-audience option[value=selected_numbers]").count(), role === "doctor" ? 1 : 0);
      }
    }
    await staff.goto("/appointments");
    await capture(staff, "appointments", "Appointments", width);
    await staff.goto("/book");
    await capture(staff, "booking", before ? await staff.locator("h1").innerText() : "Book by phone", width);
    await staff.goto(`/patients/${patient}`);
    await staff.getByRole("button", { name: "Documents", exact: true }).click();
    await staff.locator('input[type="file"]:enabled').waitFor();
    await capture(staff, "documents", "Documents on file", width);
  }
  if (before) return;
  const doc = await PDFDocument.create();
  doc.addPage().drawText("Synthetic medical aid test");
  const bytes = Buffer.from(await doc.save());
  const filename = "Synthetic medical aid submission.pdf";
  await staff.locator("#doc-category").selectOption("medical_aid_card");
  await staff.locator("#doc-file").setInputFiles({ name: filename, mimeType: "application/pdf", buffer: bytes });
  const row = staff.getByRole("listitem").filter({ hasText: filename });
  await row.waitFor();
  const [view] = await Promise.all([staff.waitForResponse(r => r.url().includes("/documents/") && r.request().method() === "GET"), row.getByRole("button", { name: "View", exact: true }).click()]);
  assert.equal(view.status(), 200);
  const signed = await view.json();
  assert.equal(new URL(signed.url).hostname, "127.0.0.1");
  const original = await ctx.staff.api.get(signed.url);
  assert.deepEqual(await original.body(), bytes);
  const [singleDownload, exportResponse] = await Promise.all([staff.waitForEvent("download"), staff.waitForResponse(r => r.url().endsWith("/documents/export") && r.request().method() === "POST"), row.getByRole("button", { name: "Download PDF" }).click()]);
  assert.equal(exportResponse.status(), 200);
  assert.match(exportResponse.headers()["cache-control"], /no-store/);
  assert.match(exportResponse.headers()["content-type"], /application\/pdf/);
  assert.deepEqual(await readFile(await singleDownload.path()), bytes, "Downloaded PDF must match the uploaded original");
  await row.getByRole("checkbox").focus();
  await staff.keyboard.press("Space");
  await staff.getByRole("button", { name: "Download selected (1) as PDF" }).waitFor();
  await staff.getByRole("button", { name: "Clear selection" }).click();
  assert.equal(await staff.getByRole("button", { name: /Download selected/ }).count(), 0);
  const second = "Synthetic supporting document.pdf";
  const secondPdf = await PDFDocument.create();
  secondPdf.addPage().drawText("Synthetic supporting document");
  await staff.locator("#doc-file").setInputFiles({ name: second, mimeType: "application/pdf", buffer: Buffer.from(await secondPdf.save()) });
  const secondRow = staff.getByRole("listitem").filter({ hasText: second });
  await secondRow.waitFor();
  await row.getByRole("checkbox").check();
  await secondRow.getByRole("checkbox").check();
  const [combinedDownload, combined] = await Promise.all([staff.waitForEvent("download"), staff.waitForResponse(r => r.url().endsWith("/documents/export") && r.request().method() === "POST"), staff.getByRole("button", { name: "Download selected (2) as PDF" }).click()]);
  assert.equal(combined.status(), 200);
  assert.equal((await PDFDocument.load(await readFile(await combinedDownload.path()))).getPageCount(), 2);
  // Interrupt the local list request once to exercise loading, failure and recovery.
  const listUrl = `**/api/v1/patients/${patient}/documents`;
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  await staff.route(listUrl, async route => { await paused; await route.abort(); });
  await staff.getByRole("button", { name: "Demographics", exact: true }).click();
  await staff.getByRole("button", { name: "Documents", exact: true }).click();
  await staff.getByText("Loading documents…").waitFor();
  release();
  await staff.getByRole("button", { name: "Retry" }).waitFor();
  await staff.unroute(listUrl);
  await staff.getByRole("button", { name: "Retry" }).click();
  await secondRow.waitFor();
  await staff.goto("/messages?section=settings");
  await staff.getByRole("heading", { name: "Compose a message" }).waitFor();
  assert.equal(await staff.getByText("Zoom Connect balance").count(), 0);
  await staff.locator("#sms-template").selectOption("Custom message");
  await staff.locator("#sms-message").fill("A".repeat(161));
  await staff.getByText("2 SMS parts for this message", { exact: false }).waitFor();
  await staff.locator("#sms-audience").selectOption("individual");
  assert(await staff.getByRole("button", { name: "Check recipients" }).isDisabled());
  const previewPane = staff.getByRole("complementary", { name: "SMS preview" });
  const greeting = "Dear {first_name}, please contact the rooms.";
  await staff.locator("#sms-message").fill(greeting);
  await previewPane.getByText(greeting, { exact: true }).waitFor();
  // These names and file numbers belong to the local synthetic registry.
  const previewFiles = sql("select file_number || '|' || first_names from public.patients where status='active' and archived_at is null order by file_number limit 2").split("\n");
  assert.equal(previewFiles.length, 2);
  for (const entry of previewFiles) {
    const [fileNumber, names] = entry.split("|");
    const first = names.trim().split(/\s+/)[0];
    const rendered = greeting.replace("{first_name}", first[0].toUpperCase() + first.slice(1).toLowerCase());
    await staff.locator("#sms-patient").fill(fileNumber);
    await staff.getByRole("button", { name: new RegExp(fileNumber) }).click();
    await previewPane.getByText(rendered, { exact: true }).waitFor();
    assert.equal(await staff.locator("#sms-message").inputValue(), greeting);
  }
  await staff.getByRole("button", { name: /^Remove / }).click();
  await previewPane.getByText(greeting, { exact: true }).waitFor();
  assert(await staff.getByRole("button", { name: "Check recipients" }).isDisabled());
  await staff.goto("/messages?section=campaigns");
  await staff.getByText("No campaigns yet.").waitFor();
  await staff.goto("/appointments", { waitUntil: "networkidle" });
  const disclosure = staff.locator("details").filter({ has: staff.locator("summary", { hasText: "New appointment" }) });
  const summary = disclosure.locator("summary");
  assert.equal(await disclosure.getAttribute("open"), null);
  await summary.press("Enter");
  const referrals = disclosure.getByRole("link", { name: "Open referrals" });
  try {
    await referrals.waitFor({timeout: 5000});
  } catch (error) {
    throw new Error("Appointment keyboard disclosure failed: " + JSON.stringify(await disclosure.evaluate(el => ({
      open: el.open, focus: document.activeElement?.tagName, text: el.textContent, href: el.querySelector("a")?.pathname,
    }))), {cause: error});
  }
  await doctor.goto("/messages?section=approvals");
  await doctor.getByText("No campaigns are waiting for approval.").waitFor();
  await doctor.goto("/messages?section=settings");
  await doctor.getByText("Zoom Connect balance").waitFor();
  // Only the isolated fixture server has the synthetic provider.
  sql("update public.messaging_settings set sms_enabled=true where id=1");
  sql(`update public.patients set phone='+27821234567' where id='${patient}'`);
  await doctor.locator("#notice-cap").fill("5");
  await doctor.getByRole("button", { name: "Save standing approval" }).click();
  await doctor.getByText("Standing approval saved.").waitFor();
  await staff.goto(`/patients/${patient}`);
  await staff.getByRole("button", { name: "Documents", exact: true }).click();
  await staff.getByRole("link", { name: "Prepare medical aid SMS" }).click();
  await staff.getByRole("button", { name: "Check recipients" }).click();
  const submission = staff.getByRole("button", { name: "Confirm submission and queue SMS" });
  await submission.waitFor();
  await staff.screenshot({ path: `${directory}/medical-aid-confirmation-mobile.png`, fullPage: true });
  staff.once("dialog", dialog => dialog.accept());
  await submission.click();
  await staff.getByText(/Medical aid notice recorded/).waitFor();
  const dispatch = `from public.sms_dispatches where purpose='medical_aid_submission' and patient_id='${patient}'`;
  for (let i = 0; i < 40 && sql("select status " + dispatch) !== "submitted"; i++) await new Promise(r => setTimeout(r,250));
  assert.equal(sql("select count(*) " + dispatch), "1");
  assert.equal(sql("select status " + dispatch), "submitted");
  sql(`select public.apply_sms_status(provider_message_id,'DELIVERED',1,'poll','fixture-delivered') ${dispatch}`);
  await staff.goto("/messages?section=history");
  await staff.getByText(/Delivered/).first().waitFor();
  await staff.goto("/messages");
  await staff.locator("#sms-audience").selectOption("selected_patients");
  const file = sql(`select file_number from public.patients where id='${patient}'`);
  await staff.locator("#sms-patient").fill(file);
  await staff.getByRole("button", {name: new RegExp(file)}).click();
  const secondFile = sql(`select file_number from public.patients where id<>'${patient}' and status='active' and archived_at is null and not public.patient_is_minor(is_minor,date_of_birth,current_date) and phone ~ '^\\+2782[0-9]{7}$' order by file_number limit 1`);
  await staff.locator("#sms-patient").fill(secondFile);
  await staff.getByRole("button",{name: new RegExp(secondFile)}).click();
  await staff.getByText("2 selected · Up to 50 patients").waitFor();
  await staff.locator("#sms-message").fill("Please contact the practice.");
  await staff.getByRole("button", {name: "Check recipients"}).click();
  staff.once("dialog", dialog => dialog.accept());
  await staff.getByRole("button", {name:"Submit for doctor approval"}).click();
  await staff.getByText(/Saved as SC-/).waitFor();
  assert.equal(sql("select status from public.sms_campaigns where audience='registered_patients'"), "draft");
  await doctor.goto("/messages?section=approvals");
  await doctor.getByText("Please contact the practice.").waitFor();
  const review = sql("select id from public.sms_campaigns where audience='registered_patients'");
  const snapshot = sql(`select snapshot_sha256 from public.sms_campaigns where id='${review}'`);
  // Approve a future day to keep this proof independent of the local 18:00 cutoff.
  const scheduledFor = new Date(Date.now() + 86400000);
  scheduledFor.setUTCHours(8,0,0,0);
  const approval = { snapshotSha256: snapshot, recipientCount: 2, segmentTotal: 2, estimatedCredits: 2, scheduledFor: scheduledFor.toISOString() };
  const approvePath = `/api/v1/messages/campaigns/${review}/approve`;
  const deny = await staff.request.post(approvePath, { data: approval });
  assert([403,404].includes(deny.status()));
  await doctor.getByRole("combobox", { name: /When to start sending/ }).selectOption("later");
  const nextDay = scheduledFor.toISOString().slice(0,10);
  const startTime = doctor.getByLabel(/Start sending .* at/);
  const approveButton = doctor.getByRole("button", {name:"Approve and schedule"});
  await startTime.fill(nextDay + "T19:00");
  await approveButton.click();
  await doctor.getByRole("alert").filter({hasText:"18:00"}).waitFor();
  await startTime.fill(nextDay + "T08:00");
  doctor.once("dialog", dialog => dialog.accept());
  const [approved] = await Promise.all([
    doctor.waitForResponse(r => r.url().endsWith(approvePath) && r.request().method() === "POST"),
    approveButton.click(),
  ]);
  assert.equal(approved.status(),200);
  await doctor.getByText("No campaigns are waiting for approval.").waitFor();
  assert.equal(sql(`select to_char(scheduled_for at time zone 'UTC','YYYY-MM-DD HH24:MI') from public.sms_campaigns where id='${review}'`), nextDay + " 06:00");
  assert.equal(sql(`select distinct status from public.sms_dispatches where campaign_id='${review}'`), "queued");
  sql("update public.messaging_settings set reminder_offsets_minutes=array[1440,120] where id=1");
  await doctor.getByRole("link", {name:"Automated communications"}).click();
  const hours = doctor.getByLabel("Hours before the appointment");
  await hours.fill("");
  assert.equal(await hours.inputValue(),"");
  const saveSettings = doctor.getByRole("button", {name:"Save settings"});
  await saveSettings.click();
  await doctor.getByText("Enter the reminder time as whole hours from 1 to 168.").waitFor();
  await hours.fill("4");
  async function saveHours() {
    const [saved] = await Promise.all([
      doctor.waitForResponse(r => r.url().endsWith("/messages/settings") && r.request().method() === "PATCH"),
      saveSettings.click(),
    ]);
    assert.equal(saved.status(),200);
    assert.equal(sql("select reminder_offsets_minutes from public.messaging_settings where id=1"),"{240,120}");
  }
  await saveHours();
  await saveHours();
  for (const name of ["Campaigns", "Message history", "Campaigns", "Message history"]) {
    await doctor.getByRole("link",{name,exact:true}).click();
    await doctor.getByRole("heading",{name,exact:true}).waitFor();
  }
  assert.deepEqual(errors, []);
}
