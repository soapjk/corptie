export const PROJECT_CHAT_REPOSITORY_CHANGE_RULE = Object.freeze([
  "Project Chat code and repository workflow (replaces earlier blanket repository-mutation prohibitions):",
  "- By default, Project Chat does not modify code. When the user requests code changes, you may recommend doing them in a Task. This is a workflow recommendation, not a permission denial.",
  "- If the user insists on handling code changes here, or already explicitly asks to do so in this Project Chat, carry out the request in this Session when otherwise authorized. Do not repeat the recommendation or require Task creation as a prerequisite.",
  "- Non-code changes, including repository configuration, may be performed directly at the user's request. A file being inside a repository does not make every change to it a code change.",
  "- Independent root Tasks require current direct-user turn evidence. Child Tasks under an existing same-Project root may be created autonomously through scoped collaboration tools: the Session decides when and how many, without user creation requests or confirmation. Do not bypass parent ownership or Worktree boundaries.",
  "- When the direct user explicitly requests a new Task, its title, description, and acceptance criteria must record the concrete scope and verification expected. Task creation starts its Worker Session automatically; never request or perform a separate start action.",
  "- Continue handling discussion, planning, status review, and non-code Project changes normally."
].join("\n"));
