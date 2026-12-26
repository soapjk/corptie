// Both editions use the same identities, code, test inputs and conversation
// structure. Only the content written to the new showcase changes language.
export function showcaseData(language) {
  if (language !== "zh" && language !== "en") throw new Error("Expected zh or en for the showcase language.");
  const pick = (zh, en) => language === "en" ? en : zh;
  const labels = pick(
    { user: "你", plan: "执行计划", progress: "计划", files: "文件改动" },
    { user: "You", plan: "Execution plan", progress: "Plan", files: "Changed files" }
  );
  const bots = {
    lin: [pick("林夏", "Lin"), pick("产品设计", "Product design"), "anime-girl",
      pick("从用户的操作顺序出发，先确认最重要的反馈和需要保留的退路。",
        "Walk through the user's actions. Identify where they need feedback and which changes they should be able to undo.")],
    kai: [pick("凯文", "Kevin"), pick("客户端工程", "Client engineering"), "ceramic-robot",
      pick("实现界面与本地状态，优先处理离线、恢复和多设备切换。",
        "Build the interface and local state. Cover offline use, reconnection and switching devices first.")],
    yan: [pick("北岩", "Yan"), pick("服务端工程", "Backend engineering"), "ink-boy",
      pick("明确接口与数据约束，用最小输入说明边界情况。",
        "Define API contracts and data constraints. Illustrate edge cases with the smallest reproducible input.")],
    moka: [pick("摩卡", "Mocha"), pick("质量保障", "Quality assurance"), "cartoon-dog",
      pick("把复现步骤转成可重复执行的用例，区分观察结果与推断。",
        "Turn reproduction steps into repeatable tests. Separate observed results from hypotheses.")],
    echo: [pick("回声", "Echo"), pick("数据分析", "Data analysis"), "pixel-robot",
      pick("说明指标口径，用具体数字和图表回答问题。",
        "Explain how each metric is calculated. Answer questions with numbers and charts.")],
    chen: [pick("陈墨", "Chen"), pick("视觉设计", "Visual design"), "elderly-man",
      pick("关注留白、层次和色彩，给出可复用的视觉规则。",
        "Focus on spacing, visual hierarchy and color. Suggest design rules the team can reuse.")]
  };

  const projects = [
    {
      name: "Luma", team: ["kai", "lin", "yan", "moka"],
      description: pick("摄影师的多端选片工具", "Review and select photos across devices"),
      memories: [
        pick("原片永远保留在本地。设备间只同步照片编号和选片状态。",
          "Original photos stay on the device. Only photo IDs and selection states sync across devices."),
        pick("同一张照片按修订号合并。取消星标也是一次修改。",
          "Merge changes to each photo by revision number. Removing a star counts as an edit.")
      ],
      file: "favorites", commit: pick("按拍摄顺序列出星标照片", "List starred photos in capture order"),
      check: pick("保留最新选择并忽略旧记录", "Keep the latest selection and ignore stale events"),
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
      discussion: [
        pick("离线选片流程", "OfflinePicks"),
        pick("在地铁里选好照片，出站后才有网络。应该让用户等同步吗？",
          "I pick photos on the subway and get my connection back at the station. Should I have to wait for sync?"),
        pick("点星标时立即更新相册，把修改记在本地。恢复连接后只传选片记录，原片留在设备上。\n\n相册顶部只在有未同步修改时显示数量，点进去能看到具体是哪几张。",
          "Update the album as soon as you tap a star. Save each edit locally and sync the selections when you reconnect. The originals stay on your device.\n\nShow a count above the album while edits are pending. Tap it to see which photos still need to sync.")
      ],
      tasks: [
        { key: "favorites", title: pick("离线星标同步", "OfflineStarSync"), bot: "kai",
          recap: pick("最终只保留 DSC_0318。DSC_0241 在 iPad 上的第 3 次修改取消了星标，晚到的第 2 次修改不会把它加回来。",
            "Only DSC_0318 remains in Favorites. Revision 3 on iPad removed the star from DSC_0241, so the late revision 2 cannot add it back."),
          turns: [
            [pick("我在 iPad 上取消了星标，Mac 联网后它又回来了。帮我查一下。",
              "I removed a star on my iPad. When my Mac came back online, the star came back too. Can you check why?"),
            pick("两台设备都发回了 DSC_0241 的记录。旧逻辑只筛选带星标的记录，先把取消操作过滤掉了。\n\n| 设备 | 修订号 | 选择 |\n| --- | --- | --- |\n| iPad | 3 | 取消星标 |\n| Mac | 2 | 加星标 |",
              "Both devices sent updates for DSC_0241. The old filter kept only starred photos, so it discarded the newer edit before comparing revisions.\n\n| Device | Revision | Action |\n| --- | --- | --- |\n| iPad | 3 | Remove star |\n| Mac | 2 | Add star |")],
            [pick("按最新一次选择合并。同一批照片重复同步也不能多出一张。",
              "Keep the latest choice. Syncing the same batch twice should never add a duplicate."),
            pick("**选片结果已按修订号合并。**\n\n- DSC_0241 保留 iPad 上的取消操作。\n- DSC_0318 重复到达两次，列表里只出现一次。\n\n可以在 `favorites.mjs` 查看改动，再用 `node --test` 重放这组记录。",
              "**The latest revision now wins.**\n\n- DSC_0241 stays unstarred, as you left it on iPad.\n- DSC_0318 arrived twice and appears just once.\n\nReview the change in `favorites.mjs` and run `node --test` to replay these events.")]
          ],
          plan: pick(["复现旧记录覆盖问题", "按照片编号合并修订", "检查乱序与重复同步"],
            ["Reproduce the stale star", "Merge revisions by photo ID", "Test reordered and duplicate events"]) },
        { key: "revision", parent: "favorites", title: pick("对齐修订号规则", "RevisionRules"), bot: "yan",
          turns: [[pick("移动端晚到的旧记录要拒收吗？", "Should we reject older edits that arrive late from mobile?"),
            pick("可以正常确认收到。只在修订号更大时替换本地状态，相同修订号重复送达时不再触发写入。",
              "Acknowledge the event. Update local state only when the revision is newer. Receiving the same revision twice should cause just one write.")]] },
        { key: "replay", parent: "favorites", title: pick("回放双端离线操作", "ReplayOfflineEdits"), bot: "moka",
          turns: [[pick("准备一组能稳定复现的选片记录。", "Give me a repeatable test for the two devices."),
            pick("先取消 DSC_0241，再收到它的旧星标。随后重复提交两条 DSC_0318。最终相册应该只剩 DSC_0318 一张。",
              "Remove the star from DSC_0241, then send its older starred revision. Send the same update for DSC_0318 twice. Only DSC_0318 should remain in the album.")]] },
        { key: "album", title: pick("相册空状态", "EmptyAlbums"), bot: "lin",
          turns: [[pick("相册没有内容时，怎么区分没选照片和还没同步？",
              "How can people tell an empty album from one that is still syncing?"),
            pick("首次使用保留导入入口。另一台设备已经选了照片时，显示上次同步时间和刷新操作，先保留本机缩略图。",
              "Offer Import on first use. If another device has selections, show the last sync time and a refresh action. Keep any local thumbnails visible.")]] }
      ]
    },
    {
      name: "TrailNotes", team: ["yan", "kai", "lin"],
      description: pick("离线徒步路线与沿途记录", "Offline hiking routes and trail journals"),
      memories: [
        pick("轨迹点按采集顺序保存。海拔用米，下降路段不计入累计爬升。",
          "Keep track points in recording order. Measure elevation in meters and count only uphill segments toward elevation gain."),
        pick("没有网络时仍能浏览下载过的路线和营地。",
          "Downloaded routes and campsites must stay available offline.")
      ],
      file: "climb", commit: pick("计算路线首尾高差", "Calculate the elevation difference between endpoints"),
      check: pick("下坡不抵消上坡", "Downhill sections do not cancel out climbs"),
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
      discussion: [
        pick("周末路线卡片", "RoutePreview"),
        pick("周末出发前最需要看哪些信息？", "What should I check before heading out for a weekend hike?"),
        pick("把全程距离、累计爬升和预计用时放在地图下方。离线包的下载状态紧靠出发按钮，方便出门前确认。",
          "Show distance, elevation gain and estimated time below the map. Put the offline download status beside Start so you can check it before leaving.")
      ],
      tasks: [
        { key: "climb", title: pick("累计爬升计算", "ElevationGain"), bot: "yan",
          plan: pick(["核对轨迹", "累加正向高差"], ["Check the track points", "Add up the uphill segments"]),
          turns: [[pick("路线中间有下坡，为什么累计爬升只有 190 米？",
              "This route dips in the middle. Why does it show only 190 m of climbing?"),
            pick("原来算的是首尾高差。两段上坡分别为 90 米、140 米，中间下降 40 米。现在累计爬升为 **230 米**。",
              "The old calculation used the difference between the start and finish. The two climbs add 90 m and 140 m, with a 40 m descent in between. Total elevation gain is now **230 m**.")]] },
        { key: "cache", title: pick("离线地图缓存", "OfflineMaps"), bot: "kai",
          turns: [[pick("下载过程中断网，已经存下来的地图能继续用吗？",
              "If I lose my connection halfway through a download, can I still use the map?"),
            pick("已完成的地图块可以直接读。恢复连接后按缺失清单续传，等整条路线齐全再更新离线标记。",
              "Yes. Saved tiles are immediately available. When the connection returns, fetch only the missing tiles and mark the route available offline once it is complete.")]] }
      ]
    },
    {
      name: "InkPad", team: ["chen", "kai", "moka"],
      description: pick("适配触控笔的轻量绘画工具", "A lightweight sketchbook for stylus drawing"),
      memories: [
        pick("预览与导出使用同一条笔压曲线。最细笔触为 1 像素，最粗为 8 像素。",
          "Use the same pressure curve for preview and export. Stroke width ranges from 1 to 8 pixels."),
        pick("橡皮擦与画笔各自记住上一次选中的尺寸。", "Remember the brush and eraser sizes separately.")
      ],
      file: "stroke", commit: pick("根据笔压计算线宽", "Set stroke width from pen pressure"),
      check: pick("轻触也能留下笔迹", "A light touch still leaves a mark"),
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
      discussion: [
        pick("速写工具栏", "SketchToolbar"),
        pick("横屏画画时能把工具栏移到左边吗？", "Can I move the toolbar to the left in landscape?"),
        pick("可以让工具栏贴近非握笔手一侧。颜色、笔刷与撤销保持固定顺序，换手时只移动整条工具栏。",
          "Place the toolbar by your free hand. Keep color, brush and undo in the same order when switching sides.")
      ],
      tasks: [
        { key: "stroke", title: pick("修复起笔断线", "FirstStroke"), bot: "kai",
          plan: pick(["检查首个采样点", "限制笔触范围"], ["Inspect the first sample", "Clamp the stroke width"]),
          turns: [[pick("轻轻落笔时第一段线看不见。", "When I start drawing lightly, the first part of the line disappears."),
            pick("第一帧的笔压可能为零。现在落笔至少保留 1 像素，再随笔压逐步增加到 8 像素。",
              "The first sample can have zero pressure. Strokes now start at 1 pixel and grow to 8 pixels as you press harder.")]] },
        { key: "palette", title: pick("水彩调色盘", "Watercolors"), bot: "chen",
          turns: [[pick("帮我挑一组适合画海边日落的颜色。", "Pick a watercolor palette for a sunset by the sea."),
            pick("从天空到海面依次用浅杏 `#F6CEAB`、珊瑚 `#E98772`、灰蓝 `#617D96`。海面只留一小条暖色反光。",
              "Start with apricot `#F6CEAB` in the sky, then coral `#E98772` at the horizon and slate blue `#617D96` in the water. Leave a thin streak of warm light on the waves.")]] }
      ]
    }
  ];

  const chart = {
    version: 1, type: "bar", title: pick("各阶段保留的照片", "Photos by stage"), unit: pick("张", "photos"),
    data: [
      { label: pick("拍摄", "Captured"), value: 240 },
      { label: pick("初选", "Shortlisted"), value: 86 },
      { label: pick("精修", "Retouched"), value: 24 }
    ]
  };
  const conversations = [
    ["lin", pick("画廊动线", "GalleryFlow"),
      pick("第一次来展览的人应该从哪幅作品开始看？", "Which photo should visitors see first at the exhibition?"),
      pick("入口先放一张能交代地点的全景，再接两个近景。把人物特写放在转角，让视线有一次自然停顿。",
        "Open with a wide shot that establishes the place. Follow it with two details, then hang a portrait at the turn to give people a natural pause.")],
    ["kai", pick("多端快捷键", "Shortcuts"),
      pick("平板接上键盘后，选片怎么操作方便？", "How should I pick photos with a keyboard attached to my iPad?"),
      pick("左右键翻片，空格预览，数字键标星。接入键盘后，在长按菜单里显示对应的快捷键。",
        "Use the arrow keys to browse, Space for a preview and the number keys to rate photos. Show the shortcuts in the long-press menu when a keyboard is connected.")],
    ["yan", pick("增量同步游标", "SyncCursor"),
      pick("接口中断时从哪里继续？", "Where should sync resume after an interruption?"),
      pick("每页数据落盘后再保存游标。中途断开就从上一页末尾继续，重复记录按编号和修订号去重。",
        "Save the cursor after each page is on disk. Resume from the end of the last complete page and deduplicate by ID and revision.")],
    ["moka", pick("发布前检查", "ReleaseChecks"),
      pick("移动端更新之前还有哪些关键场景要走一遍？", "Which flows should we test before the mobile release?"),
      pick("1. 飞行模式下修改一条记录。\n2. 强制退出后重新打开，确认修改仍在。\n3. 联网并在另一台设备核对结果。",
        "1. Edit a record in airplane mode.\n2. Force quit and reopen the app. Check that the edit survived.\n3. Reconnect and confirm the result on another device.")],
    ["chen", pick("线稿与留白", "NegativeSpace"),
      pick("速写里树、房子和人挤在一起了，怎么调整？", "The tree, house and figure feel crowded in my sketch. What should I change?"),
      pick("让树冠伸出画面上沿，房子只保留一侧屋檐。人物前方留出一段空路，读者会自然顺着路看过去。",
        "Let the tree canopy run past the top edge. Keep just one side of the roof in frame. Leave an open path ahead of the figure to guide the eye.")],
    ["echo", pick("周末选片复盘", "WeekendPicks"),
      pick("这次拍了 240 张照片，初选留下 86 张，精修了 24 张。帮我看一下筛选过程。",
        "I shot 240 photos this weekend, shortlisted 86 and retouched 24. How did the selection go?"),
      pick("最终精修了全部照片的 **10%**。", "You retouched **10%** of the photos you took.") +
        "\n\n```corptie-chart\n" + JSON.stringify(chart) + "\n```\n\n" +
        pick("初选保留了约 36%，其中约 28% 进入精修。",
          "About 36% made the shortlist. Of those, about 28% went on to retouching.")]
  ];
  return { bots, projects, conversations, labels };
}
