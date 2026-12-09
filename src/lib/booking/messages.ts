// Patient-facing confirmation texts. Plain and short: an SMS confirmation fits
// in two parts with the manage link.
import { formatDate, formatTime } from "@/lib/booking/slots";

export type ConfirmationDetails = {
  firstName: string;
  reference: string;
  startsAt: string;
  typeName: string;
  locationName: string;
  locationAddress: string;
  locationPhone: string | null;
  practiceName: string;
  manageUrl: string;
};

// SMS text goes through Zoom Connect: no appointment type, reason or any
// other clinical detail, only when and where.
export function confirmationSms(d: ConfirmationDetails): string {
  return (
    `${d.practiceName}: ${d.firstName ? `${d.firstName}, your` : "Your"} appointment is booked for ` +
    `${formatDate(d.startsAt)} at ${formatTime(d.startsAt)}, ${d.locationName}. Ref ${d.reference}. ` +
    `Bring your ID and medical aid card. To cancel or move: ${d.manageUrl}`
  );
}

export function reminderSms(args: {
  practiceName: string;
  firstName: string;
  startsAt: string;
  locationName: string;
  locationPhone: string | null;
}): string {
  return (
    `${args.practiceName}: reminder${args.firstName ? `, ${args.firstName}` : ""}. Your appointment is on ` +
    `${formatDate(args.startsAt)} at ${formatTime(args.startsAt)}, ${args.locationName}.` +
    (args.locationPhone ? ` Can't make it? Call ${args.locationPhone}.` : "")
  );
}

export function rescheduledSms(args: {
  practiceName: string;
  firstName: string;
  startsAt: string;
  locationName: string;
  reference: string;
}): string {
  return (
    `${args.practiceName}: ${args.firstName ? `${args.firstName}, your` : "Your"} appointment (Ref ${args.reference}) ` +
    `has moved to ${formatDate(args.startsAt)} at ${formatTime(args.startsAt)}, ${args.locationName}.`
  );
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function confirmationEmail(d: ConfirmationDetails): { subject: string; html: string; text: string } {
  const when = `${formatDate(d.startsAt)} at ${formatTime(d.startsAt)}`;
  const subject = `Appointment confirmed: ${when} (${d.reference})`;
  const lines = [
    `${d.firstName ? `Dear ${d.firstName},` : "Hello,"}`,
    "",
    `Your appointment with ${d.practiceName} is booked.`,
    "",
    `What: ${d.typeName} (in person)`,
    `When: ${when}`,
    `Where: ${d.locationName}, ${d.locationAddress}`,
    `Reference: ${d.reference}`,
    "",
    "Please arrive 10 minutes early and bring your ID, medical aid card, and any referral letter, scans or test results.",
    "",
    `Can't make it? Cancel here and book a new time: ${d.manageUrl}`,
    d.locationPhone ? `Questions: call the rooms on ${d.locationPhone}.` : "",
    "",
    d.practiceName,
  ].filter((l, i, all) => !(l === "" && all[i - 1] === ""));
  const text = lines.join("\n");

  const row = (label: string, value: string) =>
    `<tr><td style="padding:4px 16px 4px 0;color:#555">${label}</td><td style="padding:4px 0"><strong>${escapeHtml(value)}</strong></td></tr>`;
  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#111;line-height:1.5">
<p>${d.firstName ? `Dear ${escapeHtml(d.firstName)},` : "Hello,"}</p>
<p>Your appointment with ${escapeHtml(d.practiceName)} is booked.</p>
<table style="border-collapse:collapse;margin:12px 0">
${row("What", `${d.typeName} (in person)`)}
${row("When", when)}
${row("Where", `${d.locationName}, ${d.locationAddress}`)}
${row("Reference", d.reference)}
</table>
<p>Please arrive 10 minutes early and bring your ID, medical aid card, and any referral letter, scans or test results.</p>
<p><a href="${escapeHtml(d.manageUrl)}">Cancel or change this appointment</a></p>
${d.locationPhone ? `<p>Questions: call the rooms on ${escapeHtml(d.locationPhone)}.</p>` : ""}
<p>${escapeHtml(d.practiceName)}</p>
</body></html>`;
  return { subject, html, text };
}

export function practiceCancellationSms(args: {
  practiceName: string;
  firstName: string;
  startsAt: string;
  reference: string;
  bookUrl: string;
  phone: string | null;
}): string {
  return (
    `${args.practiceName}: ${args.firstName ? `${args.firstName}, we` : "We"} had to cancel your appointment on ` +
    `${formatDate(args.startsAt)} at ${formatTime(args.startsAt)} (Ref ${args.reference}). ` +
    `Please book a new time: ${args.bookUrl}${args.phone ? ` or call ${args.phone}` : ""}. Apologies.`
  );
}
