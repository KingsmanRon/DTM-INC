import { z } from "zod";

// An ISO 8601 date-time with a time zone, exactly as zod 3's
// `z.string().datetime({ offset: true })` accepted it: Z or an offset with or
// without a colon (+02:00, +0200), seconds and fractions optional, real
// calendar dates (leap years included). zod 4's version also demands seconds
// and a colon in the offset, which would refuse ACCESS deliveries and clients
// that zod 3 accepted. Date.parse and Postgres timestamptz read every form.
const DATE =
  "((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))";
const TIME = "([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d(\\.\\d+)?)?";
export const OFFSET_DATETIME = new RegExp(`^${DATE}T${TIME}(Z|([+-]\\d{2}:?\\d{2}))$`);

export const offsetDateTime = () => z.string().regex(OFFSET_DATETIME, "Invalid datetime");
