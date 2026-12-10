// Limestone DSB (Amherstview PS) 2026–2027 school year, from
// https://amherstviewps.limestone.on.ca/school-year-calendar
// Next year: upload the board's PDF in Setup → School year instead.
export const LDSB_2026_27 = {
  name: "Limestone DSB 2026–27",
  source: "https://amherstviewps.limestone.on.ca/school-year-calendar",
  days: [
    { date: "2026-09-01", title: "PA day", no_school: true },
    { date: "2026-09-02", title: "First day of school", no_school: false },
    { date: "2026-09-07", title: "Labour Day", no_school: true },
    { date: "2026-10-12", title: "Thanksgiving", no_school: true },
    { date: "2026-10-26", title: "PA day", no_school: true },
    { date: "2026-11-20", title: "PA day", no_school: true },
    { date: "2026-12-21", end_date: "2027-01-01", title: "Winter break", no_school: true },
    { date: "2027-01-29", title: "PA day", no_school: true },
    { date: "2027-02-15", title: "Family Day", no_school: true },
    // The board page lists March Break as "Friday, March 12 to 19" — kept as written.
    { date: "2027-03-12", end_date: "2027-03-19", title: "March break", no_school: true },
    { date: "2027-03-26", title: "Good Friday", no_school: true },
    { date: "2027-03-29", title: "Easter Monday", no_school: true },
    { date: "2027-04-23", title: "PA day", no_school: true },
    { date: "2027-05-24", title: "Victoria Day", no_school: true },
    { date: "2027-05-31", title: "PA day", no_school: true },
    { date: "2027-06-28", title: "Last day of school", no_school: false },
    { date: "2027-06-29", title: "PA day", no_school: true },
  ] as { date: string; end_date?: string; title: string; no_school: boolean }[],
};
