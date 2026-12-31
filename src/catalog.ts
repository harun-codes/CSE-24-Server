// HSTU CSE syllabus, page 4. Public catalogue only.
export const courses = [
  ["CSE 303", "Database", 3],
  ["CSE 305", "Software Engineering", 3],
  ["CSE 307", "Microprocessor and Interfacing", 3],
  ["ECE 311", "Data Communication", 3],
  ["ECN 305", "Economics", 2],
  ["CSE 302", "Software Development Sessional", 1.5],
  ["CSE 304", "Database Sessional", 1.5],
  ["CSE 308", "Microprocessor and Interfacing Sessional", 1.5],
].map(([code, name, credits]) => ({
  code,
  name,
  credits,
  type: String(name).endsWith("Sessional") ? "Sessional" : "Theory",
}));
