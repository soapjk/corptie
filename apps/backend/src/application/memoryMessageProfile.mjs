// Classification runs after dispatch. Derive a bounded hint for the current
// message without persisting it as a completed Session classification.
const development = /代码|调试|编译|前端|后端|服务端|客户端|开发(?:任务|项目|环境)|(?:开发|实现|修复).{0,20}(?:应用|功能|页面|接口|app|bug)|\b(?:coding|codebase|debug|implement|sdk|api|bug|compiler|backend|frontend)\b/iu;
const startsDevelopment = /^(?:请|现在|可以|直接|帮我|开始|继续|着手|先|\s)*开发|^(?:please\s+)?fix the bug\b/iu;
const resumesWork = /^(?:开始|继续|接着做|开工|continue|resume)[。.!！\s]*$/iu;
const fitness = /健身|锻炼|增肌|减脂|减重|体重|体脂|力量训练|训练计划|膳食|饮食|蛋白质|热量|营养摄入|(?:吃|摄入|补充).{0,6}(?:多少|几克|合适)|\b(?:workouts?|fitness|exercise|calories|protein|nutrition|diet|weight loss|how much should I eat)\b/iu;
const pets = /(?:我家|我的|我养的).{0,5}(?:猫|狗|宠物)|\bmy (?:cat|dog|pets?)\b/iu;
const personal = /我的(?:基本信息|个人|情况|背景|资料|名字|生日|家人)|我家.{0,5}养|我养的|我是谁|(?:了解|记得|记住)我(?:什么|哪些|吗)|\b(?:about me|my (?:profile|family|name|birthday)|who am I)\b/iu;
const finance = /我的(?:投资|持仓|理财|资产)|\bmy (?:portfolio|investments|finances)\b/iu;
const creative = /(?:帮我|我想)(?:写作|创作|画画|学(?:习)?)|学习计划|\b(?:study plan|creative writing)\b/iu;
const tailored = /我|\b(?:I|me|my)\b/iu;
const personalFollowup = /^(?:那|那么)?(?:我呢|适合我吗|按我的情况呢|what about me|how about me|would that work for me)[？?。！!\s]*$/iu;

export function memoryMessageProfile(message, previous, { projectProfile, personalChat = false } = {}) {
  const text = String(message ?? "").trim().slice(0, 8192);
  const profile = { topics: previous?.topics ?? [], contexts: previous?.contexts ?? [], keywords: previous?.keywords ?? [] };
  if (!text) return profile;
  // An explicit change of subject must not inherit keywords or preferences
  // from an earlier topic (e.g. implementing a fitness app).
  function current(topic, context) {
    const same = profile.contexts.includes(context);
    const contexts = context === "development" && profile.contexts.includes("project")
      ? [context, "project"] : [context];
    return { topics: [topic], contexts, keywords: same ? profile.keywords : [],
      ...(personalChat && context !== "development" && tailored.test(text) && { personalTopic: topic }) };
  }
  if (development.test(text) || startsDevelopment.test(text)
    || projectProfile === "software" && resumesWork.test(text)) {
    return current("programming", "development");
  }
  if (personalChat) {
    if (personalFollowup.test(text)) {
      const topic = profile.topics.find(value => ["fitness_health", "finance", "learning_creative", "personal", "life"].includes(value));
      if (topic) return { ...profile, personalTopic: topic };
    }
    if (pets.test(text)) return current("personal", "personal");
    if (fitness.test(text)) return current("fitness_health", "fitness");
    if (finance.test(text)) return current("finance", "finance");
    if (creative.test(text)) return current("learning_creative", "creative");
    if (personal.test(text)) return current("personal", "personal");
  }
  return profile;
}
