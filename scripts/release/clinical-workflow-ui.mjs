// Called only by the local acceptance runner after real staff and doctor login.
// The fixture database, credentials and signed Storage URLs are all local.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";

export async function checkClinicalUi({ ctx, sql, evidence, revision }) {
  const before = revision === "before";
  const directory = `${evidence}/${revision}`;
  await mkdir(directory, { recursive: true });
  const staff = ctx.staff.page;
  const doctor = ctx.doctor.page;
  const patient = sql("select id from public.patients where status='active' order by file_number limit 1");
  const errors = [];
  for (const page of [staff, doctor]) page.on("pageerror", e => errors.push(e.message));
  async function capture(page, name, heading, width) {
    await page.getByRole("heading", { name: heading, exact: true }).first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    if (!before) assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + " overflows");
    await page.screenshot({ path: `${directory}/${name}-${width}.png`, fullPage: true });
  }

  for (const width of [1440, 390]) {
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
    await capture(staff, "booking", before ? "Online booking is not available" : "Book by phone", width);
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
  const [exportResponse] = await Promise.all([staff.waitForResponse(r => r.url().endsWith("/documents/export")), row.getByRole("button", { name: "Download PDF" }).click()]);
  assert.equal(exportResponse.status(), 200);
  assert.match(exportResponse.headers()["cache-control"], /no-store/);
  assert.equal((await PDFDocument.load(await exportResponse.body())).getPageCount(), 1);
  await row.getByRole("checkbox").focus();
  await staff.keyboard.press("Space");
  await staff.getByRole("button", { name: "Download selected (1) as PDF" }).waitFor();
  await staff.getByRole("button", { name: "Clear selection" }).click();
  assert.equal(await staff.getByRole("button", { name: /Download selected/ }).count(), 0);
  await staff.goto("/messages?section=settings");
  await staff.getByRole("heading", { name: "Compose a message" }).waitFor();
  assert.equal(await staff.getByText("Zoom Connect balance").count(), 0);
  await staff.locator("#sms-template").selectOption("Custom message");
  await staff.locator("#sms-message").fill("A".repeat(161));
  await staff.getByText("2 SMS parts for this example", { exact: false }).waitFor();
  await staff.locator("#sms-audience").selectOption("individual");
  assert.equal(await staff.getByRole("button", { name: "Check recipients" }).count(), 0);
  await doctor.goto("/messages?section=settings");
  await doctor.getByText("Zoom Connect balance").waitFor();
  assert.deepEqual(errors, []);
}
