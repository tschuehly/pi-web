// Screenshot harness for the option-cards trial (untracked; option-shots/ only). ?s=transcript|drawer &q=1..4 &v=A|B
import darkTheme from "../../src/client/src/plugins/themes/pi-web-dark.css?inline";
import type { AskUserQuestion, PendingAskUser } from "../../src/shared/apiTypes";
import { AskUserCard } from "../../src/client/src/components/AskUserCard";
import { WorkbenchQuestionChips } from "../../src/client/src/components/WorkbenchQuestionChips";
import { pluginStyles } from "../../src/client/src/plugins/styles";

const theme = document.createElement("style");
theme.textContent = `${darkTheme}
  body { margin: 0; background: var(--pi-bg); color: var(--pi-text); font-family: var(--pi-font); }
  .transcript { --rail-pad: 20px; --ui-transcript-inline-start: var(--rail-pad); --ask-card-border: 0; --ask-card-radius: 0; --ask-card-bg: var(--pi-bg); padding: 8px 0; }
  .transcript > ask-user-card { border-inline-start: 3px solid var(--pi-warning); }
  .chat { display: flex; flex-direction: column; height: 100vh; }
  .chat > workbench-question-chips { flex: 1 1 0; }
  .composer { flex: 0 0 auto; height: 84px; border-top: 1px solid var(--pi-border-muted); background: var(--pi-surface); }
`;
document.head.append(theme);
pluginStyles.registerRoot(document);

const params = new URLSearchParams(location.search);
AskUserCard.optionLayout = params.get("v") === "B" ? "cards" : "rule";
const questions: Record<string, AskUserQuestion> = {
  "1": { id: "q1", question: "Ship the rename as proposed?", options: [
    { value: "yes", label: "Yes, go", recommended: true },
    { value: "change", label: "Change it" },
  ] },
  "2": { id: "q2", question: "How should the rename land?", detail: "The rename touches **14 files**; one caller still uses the old shape.", options: [
    { value: "merge", label: "Merge it as is", detail: "Fix the last caller in a follow-up.", recommended: true },
    { value: "hold", label: "Hold until fixed", detail: "Merge once the caller passes the new shape." },
    { value: "split", label: "Split the change", detail: "Land the rename, then the caller, as two commits." },
  ] },
  "3": { id: "q3", question: "Which checks should run before merging?", multiple: true, options: [
    { value: "unit", label: "Unit tests", recommended: true },
    { value: "types", label: "Type check", recommended: true },
    { value: "e2e", label: "End-to-end suite" },
    { value: "gate", label: "Full gate on a dev VM" },
  ] },
  "4": { id: "q4", question: "Where should the coordination store live after the rename?", detail: "Each move changes how many imports need updating.", options: [
    { value: "pkg", label: "Keep it in packages/workstream-session-coordination and re-export it from the index", detail: "No import changes; the index grows by one line.", recommended: true },
    { value: "store", label: "Move it into packages/workstream-store beside the other store modules it reads from", detail: "Six imports change; the store package owns all persistence." },
    { value: "new", label: "Give it a new package of its own so the controller can depend on it without the rest", detail: "Adds a package and a build step; cleanest dependency graph." },
  ] },
};
const now = new Date().toISOString();
const ask: PendingAskUser = { askId: "ask-shots", askedAt: now, updatedAt: now, revision: "r1", turnsSinceUpdate: 0, questions: [questions[params.get("q") ?? "1"]!] };

localStorage.clear();
if (params.get("s") === "drawer") {
  const chat = document.createElement("div");
  chat.className = "chat";
  const chips = new WorkbenchQuestionChips();
  chips.asks = [ask];
  chips.draftSessionId = "shots";
  chips.onSubmit = () => Promise.resolve(true);
  const composer = document.createElement("div");
  composer.className = "composer";
  chat.append(chips, composer);
  document.body.append(chat);
  await chips.updateComplete;
  await chips.openQuestion(ask.askId, 0);
} else {
  const transcript = document.createElement("div");
  transcript.className = "transcript";
  const card = new AskUserCard();
  card.ask = ask;
  card.draftSessionId = "shots";
  card.onSubmit = () => Promise.resolve(true);
  transcript.append(card);
  document.body.append(transcript);
  await card.updateComplete;
}
document.body.dataset["ready"] = "true";
