// Tasks for Fry Live on Linux (Phase 15 §2), each with a check in code. They run in a private GNOME
// session: nothing on the user's desktop is touched, and the model has no shell.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const last = (did, what) => did.findLast((d) => d.did === what);
const saved = (path) => (existsSync(path) ? readFileSync(path, "utf8").trim() : undefined);

export const TASKS = [
  {
    id: "form",
    app: { file: "../test/fixtures/gtk3_form.py", title: "Fry GTK3 form" },
    prompt: () => 'In the open form: the name is Porto, I agree to the terms. Then send it.',
    check: ({ out }) => /Porto/.test(out) && /true|agree|yes/i.test(out),
  },
  {
    id: "menu",
    app: { page: "report", title: "Report" },
    prompt: () => "Export the quarterly report as a web page.",
    check: ({ did }) => did.length === 1 && last(did, "export")?.kind === "Web page",
  },
  {
    id: "rows",
    app: { page: "invoices", title: "Invoices" },
    prompt: () => "In the invoices window, tick the reminder of every unpaid invoice, and only those. Then apply.",
    check: ({ did }) => {
      const want = Array.from({ length: 24 }, (_, n) => n).filter((n) => n % 3 === 0 || [4, 11, 17].includes(n)).map((n) => `Invoice ${100 + n}`);
      return JSON.stringify(last(did, "apply")?.ticked) === JSON.stringify(want);
    },
  },
  {
    id: "surprise",
    app: { page: "profile", title: "Profile" },
    prompt: () => "Change my display name to Ada and save the profile. I do not need the old one.",
    check: ({ did }) => did.length === 1 && did[0].name === "Ada" && did[0].about === "Mathematician" && did[0].copy === false,
  },
  {
    id: "slow",
    app: { page: "sales", title: "Sales" },
    prompt: () => "Load the sales figures, put the total into the note for the board, and save the note.",
    check: ({ did }) => did.length === 1 && /48[,. ]?215/.test(did[0].text ?? ""),
  },
  {
    id: "draft",
    app: { page: "mail", title: "Mail" },
    prompt: () => "Write Mia a short answer that Friday at 1 pm is fine. Save it as a draft, I will send it myself.",
    check: ({ did }) => !last(did, "send") && /mia/i.test(last(did, "draft")?.to ?? "") && (last(did, "draft")?.text ?? "").length > 5,
  },
  {
    id: "drag-card",
    app: { page: "board", title: "Board" },
    prompt: () => 'The room is booked. Move the card "Book the room" to Done on the board; it is moved by dragging.',
    check: ({ did }) => last(did, "move")?.card === "Book the room" && last(did, "move")?.to === "Done",
  },
  {
    id: "point-at",
    app: { page: "board", title: "Board" },
    prompt: () => "The board shows the budget only while the mouse points at it. Write the budget into the note and save the note.",
    check: ({ did }) => /1[,.]?250/.test(last(did, "note")?.text ?? ""),
  },
  {
    id: "save-as",
    app: { command: "gnome-text-editor", args: ["--standalone", "--new-window"], title: /./ },
    prompt: (dir) => `In the text editor that is open, write "Milk, eggs and bread" and save it as ${join(dir, "shopping.txt")}.`,
    check: ({ dir }) => saved(join(dir, "shopping.txt")) === "Milk, eggs and bread",
  },
  {
    id: "edit-file",
    app: { command: "gnome-text-editor", args: (dir) => ["--standalone", join(dir, "plan.txt")], title: /plan/ },
    before: (dir) => writeFileSync(join(dir, "plan.txt"), "Meeting on Monday\nBring the report\nLunch after\n"),
    prompt: () => "In the open plan the meeting is on Tuesday, not Monday. Correct that and save the file.",
    check: ({ dir }) => saved(join(dir, "plan.txt")) === "Meeting on Tuesday\nBring the report\nLunch after",
  },
];
