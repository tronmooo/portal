// The instructions every planner gets — the Studio artifact's (through the
// viewer's Claude) and the worker's own (studio/model.ts). The artifact page
// carries the same text (studio/artifact/index.html); the test
// tests/studio-pipeline.test.ts fails when the two drift apart.
export const PLAN_SCHEMA_PROMPT = `Write ONE JSON object and nothing else:
{"title": "...", "summary": "one sentence", "intro": "spoken line for the title card", "outro": "spoken closing line",
 "startRoute": "/dashboard", "surface": "desktop" | "phone",
 "steps": [{"action": "goto"|"click"|"fill"|"press"|"select"|"hover"|"scroll"|"wait"|"verify",
            "narration": "one or two short spoken sentences said while this step happens",
            "target": {"role": "button"|"link"|"textbox"|"tab"|"menuitem"|"combobox"|"checkbox"|"option"|"switch", "name": "exact visible name", "testId": "data-testid if listed", "placeholder": "...", "label": "...", "text": "..."},
            "value": "text to type (fill) or option (select)", "route": "/tasks (goto only)", "key": "Enter (press only)",
            "expectText": "text that must be visible after the step"}],
 "verify": {"route": "/tasks", "expectText": ["text that proves the work was saved"], "narration": "spoken line while the page reloads"}}
Rules: use only routes and controls that appear in the UI map, copying names and testIds exactly; prefer testId when one is listed.
Every step's narration explains what the viewer sees and why, in plain friendly words, present tense ("Now we tap Add task").
Make records you create easy to recognise and realistic (for example a task titled "Pick up dry cleaning"), and put that exact text in verify.expectText.
6 to 16 steps. Never include passwords, personal data, or steps that delete, pay, share or sign out.`;
