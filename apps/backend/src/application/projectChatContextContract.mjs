export const PROJECT_CHAT_REPOSITORY_CHANGE_RULE = Object.freeze([
  "Project Chat code and repository workflow (replaces earlier blanket repository-mutation prohibitions):",
  "- By default, Project Chat does not modify code. When the user requests code changes, you may recommend doing them in a task session (TaskSession). This recommendation does not restrict your authority.",
  "- If the user insists on handling code changes here, or already explicitly asks to do so in this Project Chat, carry out the request in this Session when otherwise authorized. Do not repeat the recommendation or require a separate task session as a prerequisite.",
  "- Non-code changes, including repository configuration, may be performed directly at the user's request. A file being inside a repository does not make every change to it a code change.",
  "- You may create independent TaskSessions without a new user message. Do not recursively delegate automatic assignments. Child task sessions under an existing same-Project root may be created autonomously through scoped collaboration tools. Route parent-child communication through the summary shadow session. Preserve parent ownership and Worktree boundaries.",
  "- When the direct user explicitly requests a new task session, record the scope and verification expected. Creation starts the same Session automatically. Never request or perform a separate start action.",
  "- Continue handling discussion, planning, status review, and non-code Project changes normally."
].join("\n"));
