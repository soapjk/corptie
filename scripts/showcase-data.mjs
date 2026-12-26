// Fictional projects and completed conversations for the Development app.
// Each project has a runnable module, a small regression case and a working diff.
export const bots = {
  lin: ["林夏", "产品设计", "anime-girl", "从用户的操作顺序出发，先确认最重要的反馈和需要保留的退路。"],
  kai: ["凯文", "客户端工程", "ceramic-robot", "实现界面与本地状态，优先处理离线、恢复和多设备切换。"],
  yan: ["北岩", "服务端工程", "ink-boy", "明确接口与数据约束，用最小输入说明边界情况。"],
  moka: ["摩卡", "质量保障", "cartoon-dog", "把复现步骤转成可重复执行的用例，区分观察结果与推断。"],
  echo: ["回声", "数据分析", "pixel-robot", "说明指标口径，用具体数字和图表回答问题。"],
  chen: ["陈墨", "视觉设计", "elderly-man", "关注留白、层次和色彩，给出可复用的视觉规则。"]
};

export const projects = [
  {
    name: "Luma", description: "摄影师的多端选片工具", team: ["kai", "lin", "yan", "moka"],
    memories: ["原片永远保留在本地。设备间只同步照片编号和选片状态。", "同一张照片按修订号合并。取消星标也是一次修改。"],
    file: "favorites", commit: "按拍摄顺序列出星标照片", check: "保留最新选择并忽略旧记录",
    original: `export function favorites(events) {
  return events.filter(event => event.starred).map(event => event.id);
}
`,
    changed: `export function favorites(events) {
  const latest = new Map();
  for (const event of events) {
    const saved = latest.get(event.id);
    if (!saved || event.revision > saved.revision) {
      latest.set(event.id, event);
    }
  }
  return [...latest.values()].filter(event => event.starred).map(event => event.id);
}
`,
    baseline: ['[{ id: "DSC_0318", revision: 1, starred: true }]', '["DSC_0318"]'],
    example: `[
  { id: "DSC_0241", revision: 3, starred: false },
  { id: "DSC_0241", revision: 2, starred: true },
  { id: "DSC_0318", revision: 1, starred: true },
  { id: "DSC_0318", revision: 1, starred: true }
]`, expected: '["DSC_0318"]',
    discussion: ["离线选片流程", "在地铁里选好照片，出站后才有网络。应该让用户等同步吗？",
      "点星标时立即更新相册，把修改记在本地。恢复连接后只传选片记录，原片留在设备上。\n\n相册顶部只在有未同步修改时显示数量，点进去能看到具体是哪几张。"],
    tasks: [
      { key: "favorites", title: "离线星标同步", bot: "kai",
        turns: [
          ["我在 iPad 上取消了星标，Mac 联网后它又回来了。帮我查一下。",
            "两台设备都发回了 DSC_0241 的记录。旧逻辑只筛选带星标的记录，先把取消操作过滤掉了。\n\n| 设备 | 修订号 | 选择 |\n| --- | --- | --- |\n| iPad | 3 | 取消星标 |\n| Mac | 2 | 加星标 |"],
          ["按最新一次选择合并。同一批照片重复同步也不能多出一张。",
            "**选片结果已按修订号合并。**\n\n- DSC_0241 保留 iPad 上的取消操作。\n- DSC_0318 重复到达两次，列表里只出现一次。\n\n可以在 `favorites.mjs` 查看改动，再用 `node --test` 重放这组记录。"]
        ], plan: ["复现旧记录覆盖问题", "按照片编号合并修订", "检查乱序与重复同步"] },
      { key: "revision", parent: "favorites", title: "对齐修订号规则", bot: "yan",
        turns: [["移动端晚到的旧记录要拒收吗？", "可以正常确认收到。只在修订号更大时替换本地状态，相同修订号重复送达时不再触发写入。"]] },
      { key: "replay", parent: "favorites", title: "回放双端离线操作", bot: "moka",
        turns: [["准备一组能稳定复现的选片记录。", "先取消 DSC_0241，再收到它的旧星标。随后重复提交两条 DSC_0318。最终相册应该只剩 DSC_0318 一张。"]] },
      { key: "album", title: "相册空状态", bot: "lin",
        turns: [["相册没有内容时，怎么区分没选照片和还没同步？", "首次使用保留导入入口。另一台设备已经选了照片时，显示上次同步时间和刷新操作，先保留本机缩略图。"]] }
    ]
  },
  {
    name: "TrailNotes", description: "离线徒步路线与沿途记录", team: ["yan", "kai", "lin"],
    memories: ["轨迹点按采集顺序保存。海拔用米，下降路段不计入累计爬升。", "没有网络时仍能浏览下载过的路线和营地。"],
    file: "climb", commit: "计算路线首尾高差", check: "下坡不抵消上坡",
    original: `export function climb(points) {
  return points.at(-1) - points[0];
}
`,
    changed: `export function climb(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.max(0, points[i] - points[i - 1]);
  }
  return total;
}
`,
    baseline: ["[820, 910]", "90"], example: "[820, 910, 870, 1010]", expected: "230",
    discussion: ["周末路线卡片", "周末出发前最需要看哪些信息？", "把全程距离、累计爬升和预计用时放在地图下方。离线包的下载状态紧靠出发按钮，方便出门前确认。"],
    tasks: [
      { key: "climb", title: "累计爬升计算", bot: "yan", plan: ["核对轨迹", "累加正向高差"],
        turns: [["路线中间有下坡，为什么累计爬升只有 190 米？", "原来算的是首尾高差。两段上坡分别为 90 米、140 米，中间下降 40 米。现在累计爬升为 **230 米**。"]] },
      { key: "cache", title: "离线地图缓存", bot: "kai",
        turns: [["下载过程中断网，已经存下来的地图能继续用吗？", "已完成的地图块可以直接读。恢复连接后按缺失清单续传，等整条路线齐全再更新离线标记。"]] }
    ]
  },
  {
    name: "InkPad", description: "适配触控笔的轻量绘画工具", team: ["chen", "kai", "moka"],
    memories: ["预览与导出使用同一条笔压曲线。最细笔触为 1 像素，最粗为 8 像素。", "橡皮擦与画笔各自记住上一次选中的尺寸。"],
    file: "stroke", commit: "根据笔压计算线宽", check: "轻触也能留下笔迹",
    original: `export function stroke(pressure) {
  return pressure * 8;
}
`,
    changed: `export function stroke(pressure) {
  const value = Math.max(0, Math.min(1, pressure));
  return 1 + 7 * value;
}
`,
    baseline: ["1", "8"], example: "0", expected: "1",
    discussion: ["速写工具栏", "横屏画画时能把工具栏移到左边吗？", "可以让工具栏贴近非握笔手一侧。颜色、笔刷与撤销保持固定顺序，换手时只移动整条工具栏。"],
    tasks: [
      { key: "stroke", title: "修复起笔断线", bot: "kai", plan: ["检查首个采样点", "限制笔触范围"],
        turns: [["轻轻落笔时第一段线看不见。", "第一帧的笔压可能为零。现在落笔至少保留 1 像素，再随笔压逐步增加到 8 像素。"]] },
      { key: "palette", title: "水彩调色盘", bot: "chen",
        turns: [["帮我挑一组适合画海边日落的颜色。", "从天空到海面依次用浅杏 `#F6CEAB`、珊瑚 `#E98772`、灰蓝 `#617D96`。海面只留一小条暖色反光。"]] }
    ]
  }
];

export const conversations = [
  ["lin", "画廊动线", "第一次来展览的人应该从哪幅作品开始看？", "入口先放一张能交代地点的全景，再接两个近景。把人物特写放在转角，让视线有一次自然停顿。"],
  ["kai", "多端快捷键", "平板接上键盘后，选片怎么操作方便？", "左右键翻片，空格预览，数字键标星。接入键盘后，在长按菜单里显示对应的快捷键。"],
  ["yan", "增量同步游标", "接口中断时从哪里继续？", "每页数据落盘后再保存游标。中途断开就从上一页末尾继续，重复记录按编号和修订号去重。"],
  ["moka", "发布前检查", "移动端更新之前还有哪些关键场景要走一遍？", "1. 飞行模式下修改一条记录。\n2. 强制退出后重新打开，确认修改仍在。\n3. 联网并在另一台设备核对结果。"],
  ["chen", "线稿与留白", "速写里树、房子和人挤在一起了，怎么调整？", "让树冠伸出画面上沿，房子只保留一侧屋檐。人物前方留出一段空路，读者会自然顺着路看过去。"],
  ["echo", "周末选片复盘", "这次拍了 240 张照片，初选留下 86 张，精修了 24 张。帮我看一下筛选过程。",
    "最终精修了全部照片的 **10%**。\n\n```corptie-chart\n" + JSON.stringify({
      version: 1, type: "bar", title: "各阶段保留的照片", unit: "张",
      data: [{label: "拍摄", value: 240}, {label: "初选", value: 86}, {label: "精修", value: 24}]
    }) + "\n```\n\n初选保留了约 36%，其中约 28% 进入精修。"]
];
