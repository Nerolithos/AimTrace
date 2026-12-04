const $ = id => document.getElementById(id);
const percent = value => value == null ? "—" : `${(value * 100).toFixed(1)}%`;
const number = (value, digits = 2) => value == null ? "—" : value.toFixed(digits);
const rankScore = value => value == null ? "—" : `${Math.round(value * 100)}/100`;
const signed = value => `${value >= 0 ? "+" : ""}${number(value, 3)}`;
const featureUnits = {vx: "°/s", vy: "°/s", turn: "°/s", ax: "°/s²", ay: "°/s²",
  path: "（0–1，无单位）", step: "（无单位）"};
const featureMeaning = {
  path: "起点到终点的直线距离除以实际移动路径长度。越接近 1，净路径越直。静止时记 0。",
  step: "每次采样间的移动距离的标准差除以均值。数值越大，步长越不均匀。静止时记 0。",
  turn: "这里测的是准星移动方向的变化。64 Hz 下，相邻两帧约隔 15.6 ms；移动方向变 30°，折算约 1,920°/s。这个数描述的是转向速度，和玩家视角转过的角度不同。",
};
const labels = {tracking: "平缓转向", flick: "高速甩枪", abrupt: "突变混合", gap: "缺失 Tick"};
const modelNames = {speed: "峰值速度", motion: "五通道运动", geometry: "运动 + 几何"};
const colors = {speed: "#ffcb79", motion: "#a9adff", geometry: "#70e7d5"};
const phaseNames = {pre: "击杀前", event: "击杀附近", post: "击杀后"};
const phaseRanges = {pre: [0, 48], event: [48, 72], post: [72, 96]};
const featureNames = {vx: "水平速度", vy: "垂直速度", ax: "水平加速度", ay: "垂直加速度",
  turn: "方向变化率", path: "路径效率", step: "步长变异系数"};
const reviewFeatureNames = {vx: "左右转动有多快", vy: "上下转动有多快",
  ax: "左右转速变化", ay: "上下转速变化", turn: "转动方向变化",
  path: "转动路线有多直接", step: "每一步转动幅度的变化"};

let study, cases, selected, detail, activeEvidence, observationRange, timer, requestId = 0;
let windowIndex = 0;
let comparison, comparisonRequest = 0;

function node(tag, content, className) {
  const element = document.createElement(tag);
  element.textContent = content;
  if (className) element.className = className;
  return element;
}

function button(content, action, className) {
  const element = node("button", content, className);
  element.type = "button";
  element.onclick = action;
  return element;
}

async function get(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`请求失败（HTTP ${response.status}）`);
  return response.json();
}

function error(message) {
  $("error").textContent = message;
  $("error").hidden = !message;
}

function modelResult(item) {
  const model = $("model").value;
  return item.models?.[model] ?? {
    score: item.score,
    queued: item.score != null && item.score >= study.metrics.geometry.threshold,
  };
}

function verdict(result) {
  return result.score == null ? "证据不足" : result.queued ? "提示复核" : "未提示复核";
}

function labelText(label) {
  return label == null ? "没有标签" : label === 1 ? "作弊" : "正常";
}

function pickExamples() {
  const byScore = [...cases].sort((a, b) => (modelResult(b).score ?? -1) - (modelResult(a).score ?? -1));
  const selections = [
    ["命中", "作弊", "提示复核", byScore.find(item => item.label === 1 && modelResult(item).queued)],
    ["误报", "正常", "提示复核", byScore.find(item => item.label === 0 && modelResult(item).queued)],
    ["漏检", "作弊", "未提示复核", byScore.find(item => {
      const result = modelResult(item);
      return item.label === 1 && result.score != null && !result.queued;
    })],
  ];
  const controls = selections.map(([name, label, decision, item]) => {
    const control = button("", () => selectCase(item), "shortcut");
    control.disabled = !item;
    control.dataset.id = item?.id ?? "";
    control.setAttribute("aria-pressed", String(item != null && item.id === selected?.id));
    control.append(node("strong", name),
      node("span", item ? `${isOfficial() ? "论文" : "数据"}标为${label} · 模型${decision}` : "当前模型的测试集无此类案例", "small"));
    return control;
  });
  if (study.synthetic) {
    const gap = cases.find(item => item.cohort === "gap");
    if (gap) {
      const control = button("缺失采样用例", () => selectCase(gap), "shortcut");
      control.dataset.id = gap.id;
      control.setAttribute("aria-pressed", String(gap.id === selected?.id));
      controls.push(control);
    }
  }
  $("quick-cases").replaceChildren(...controls);
  return selections.find(entry => entry[3])?.[3];
}

function renderQueue() {
  $("case-count").textContent = `${cases.length} 起`;
  const ordered = [...cases].sort((a, b) => (modelResult(b).score ?? -1) - (modelResult(a).score ?? -1));
  $("queue-list").replaceChildren(...ordered.map((item, index) => {
    const control = button("", () => selectCase(item), "case");
    control.dataset.id = item.id;
    control.setAttribute("aria-current", String(item.id === selected?.id));
    const description = node("span", "");
    const result = modelResult(item);
    description.append(node("strong", `测试案件 ${cases.indexOf(item) + 1}`, "case-name"),
      node("span", verdict(result), "muted small"));
    control.append(description, node("span", rankScore(result.score), "mono"));
    control.title = `第 ${index + 1} 位 · ${modelNames[$("model").value]} · 复核排序分 ${rankScore(result.score)}`;
    return control;
  }));
}

function reviewKey() {
  return `aimtrace:${study.version}:${selected.id}`;
}

function loadReview() {
  $("review-form").reset();
  $("save-status").textContent = "本机保存";
  try {
    const review = JSON.parse(localStorage.getItem(reviewKey()) || "null");
    if (review) {
      $("decision").value = review.decision;
      $("notes").value = review.notes;
      $("save-status").textContent = "已有记录";
    }
  } catch {
    $("save-status").textContent = "无法读取本机记录";
  }
}

async function selectCase(item) {
  selected = item;
  $("source-label-value").textContent = labelText(item.label);
  $("source-label-value").classList.toggle("positive", item.label === 1);
  for (const control of $("queue-list").children) {
    control.setAttribute("aria-current", control.dataset.id === item.id ? "true" : "false");
  }
  for (const control of $("quick-cases").children) {
    control.setAttribute("aria-pressed", String(control.dataset.id === item.id));
  }
  loadReview();
  await loadWindow(0);
}

function killOrdinal(index) {
  return selected.ordinals?.[index] ?? index + 1;
}

async function loadWindow(index, keepFrame = false) {
  stopPlayback();
  const request = ++requestId;
  if ($("label-comparison").open) clearComparison();
  const currentFrame = keepFrame ? $("scrubber").value : null;
  windowIndex = index;
  $("play").disabled = true;
  $("case-experiment").disabled = true;
  $("charts").hidden = true;
  $("quality").hidden = false;
  $("quality").textContent = "加载窗口中";
  $("window-meta").textContent = "";
  $("replay-title").textContent = `第 ${killOrdinal(index)} 次击杀`;
  $("disposition").textContent = verdict(modelResult(selected));
  $("disposition").classList.toggle("positive", modelResult(selected).queued);
  $("risk-score").textContent = `复核排序分 ${rankScore(modelResult(selected).score)}`;
  $("threshold-info").textContent = "";
  $("coverage").textContent = "";
  $("evidence-list").replaceChildren();
  $("model-explanation").textContent = "正在读取这一段对整场评分的影响。";
  $("window-reasons").replaceChildren();
  $("technical-charts").hidden = true;
  detail = null;
  observationRange = null;
  error("");
  const model = $("model").value;
  $("windows").replaceChildren(...selected.events.map((_, position) => {
    const control = button(`第 ${killOrdinal(position)} 次`, () => loadWindow(position));
    control.setAttribute("aria-pressed", String(index === position));
    control.setAttribute("aria-label", `第 ${killOrdinal(position)} 次击杀`);
    return control;
  }));
  try {
    const data = await get(`/api/cases/${selected.id}?model=${model}&window=${index}`);
    if (request !== requestId) return;
    detail = data;
    activeEvidence = null;
    $("window-meta").textContent = `${selected.player} · ${selected.match} · ${data.tick_rate} Hz · ${data.received} 个 Tick · 击杀 Tick ${data.event_tick}`;
    $("quality").hidden = !data.issue;
    $("quality").textContent = data.issue || "";
    $("charts").hidden = !data.frames;
    $("technical-charts").hidden = !data.frames;
    $("play").disabled = !data.frames;
    $("case-experiment").disabled = !data.frames;
    if (data.frames) {
      const duration = data.frames.at(-1).seconds - data.frames[0].seconds;
      $("replay-title").textContent = `第 ${killOrdinal(index)} 次击杀前后约 ${number(duration, 1)} 秒`;
      $("scrubber").max = data.frames.length - 1;
      $("scrubber").value = currentFrame ?? 0;
      renderObservations(data.frames);
    }
    renderRisk();
    renderReviewExplanation();
    renderEvidence();
    renderCharts();
    if ($("label-comparison").open) loadComparison();
  } catch (failure) {
    if (request === requestId) {
      $("quality").textContent = "无法加载当前窗口";
      $("model-explanation").textContent = "无法读取这一段对整场评分的影响。";
      error(failure.message);
    }
  }
}

function renderRisk() {
  const {score, threshold, valid, queued} = detail;
  $("risk-score").textContent = `复核排序分 ${rankScore(score)}`;
  $("disposition").classList.toggle("positive", queued);
  $("disposition").textContent = verdict(detail);
  $("threshold-info").textContent = `${modelNames[detail.model]} · 复核阈值 ${threshold > 1 ? "超出评分范围" : rankScore(threshold)} · 用于排序，未经概率校准`;
  $("coverage").textContent = `${valid} / ${selected.events.length} 个窗口参与评分`;
  const current = detail.priority[windowIndex] ?? 0;
  const other = detail.priority.reduce((sum, value, i) => sum + (i === windowIndex ? 0 : value ?? 0), 0);
  $("score-breakdown").textContent = score == null ? "这场没有可评分的击杀窗口。"
    : `模型起点 ${signed(detail.intercept)}，当前窗口 ${signed(current)}，其余窗口合计 ${signed(other)}。相加得到整场原始分 ${signed(detail.intercept + current + other)}，再经逻辑函数映射为 0–100 的排序分。下面的显示值经过舍入。`;
}

function renderReviewExplanation() {
  const {score, queued, valid, contributions} = detail;
  const rule = score == null ? "这场缺少可评分的片段。"
    : `模型汇总了 ${valid} 段击杀片段的视角特征，整场分数${queued ? "达到" : "低于"}复核阈值。`;
  $("model-explanation").textContent = contributions.length
    ? `${rule} 点击下方的特征定位这一段里影响评分最大的时段。`
    : `${rule} 当前片段没有可显示的评分依据。`;
  const raised = contributions.find(row => row.effect > 0);
  const lowered = contributions.find(row => row.effect < 0);
  const controls = [];
  for (const row of [raised, lowered]) {
    if (!row) continue;
    const [phase, feature] = row.key.split(".");
    const direction = row.effect > 0 ? "拉高评分最多" : "拉低评分最多";
    const [start, stop] = phaseRanges[phase];
    controls.push(button(`${direction} · ${phaseNames[phase]}的${reviewFeatureNames[feature]}`,
      () => jumpTo(start, stop - 1), "observation"));
  }
  $("window-reasons").replaceChildren(...controls);
}

function renderEvidence() {
  const rows = detail.contributions.slice(0, 5);
  const list = $("evidence-list");
  const controls = rows.map(row => {
    const [phase, feature, stat] = row.key.split(".");
    const label = `${phaseNames[phase]} · ${featureNames[feature]}${stat === "rms" ? " RMS" : ""}`;
    const control = button("", () => {
      const previous = activeEvidence;
      activeEvidence = previous === row.key ? null : row.key;
      for (const item of list.querySelectorAll("button")) {
        item.setAttribute("aria-pressed", String(item.dataset.key === activeEvidence));
      }
      if (activeEvidence) {
        if (stat === "rms") $("channel").value = feature;
        else $("channel").value = "speed";
        const [start, stop] = phaseRanges[phase];
        jumpTo(start, stop - 1);
      }
      renderCharts();
    }, "evidence-row");
    control.dataset.key = row.key;
    control.setAttribute("aria-pressed", String(activeEvidence === row.key));
    const [start, stop] = phaseRanges[phase];
    const unit = featureUnits[feature];
    const measure = node("span", "");
    measure.append(node("strong", label),
      node("span", `${frameTime(detail.frames[start])} 至 ${frameTime(detail.frames[stop - 1])} · 本段 ${number(row.value)} ${unit}`, "small muted"));
    control.append(measure, node("strong", `${signed(row.effect)} 原始分`,
      `mono ${row.effect >= 0 ? "positive" : "negative"}`));
    const card = node("div", "", "evidence-card");
    card.append(control);
    if (row.standardized != null) {
      const benchmark = `训练均值 ${number(row.center)} ${unit}，标准差 ${number(row.scale)} ${unit}。本段比均值${row.standardized >= 0 ? "高" : "低"} ${number(Math.abs(row.standardized))} 个标准差。`;
      const calculation = `${signed(row.standardized)} × 模型权重 ${signed(row.weight)} ÷ ${detail.valid} 个有效窗口 = ${signed(row.effect)} 原始分。`;
      card.append(node("p", benchmark + calculation, "small muted"));
    }
    if (featureMeaning[feature]) card.append(node("p", featureMeaning[feature], "small muted"));
    return card;
  });
  const explanation = rows.length ? "这里列出当前窗口影响最大的五项。整场原始分还包括本窗口的其他特征和其他窗口。点击任一项回看对应时段。"
    : "当前窗口没有可用于单场评分的证据。";
  list.replaceChildren(...controls, node("p", explanation, "small muted"));
}

function surface(canvas) {
  const {width, height} = canvas.getBoundingClientRect();
  if (!width || !height) return null;
  const dpr = window.devicePixelRatio || 1;
  const pixels = [Math.round(width * dpr), Math.round(height * dpr)];
  if (canvas.width !== pixels[0] || canvas.height !== pixels[1]) [canvas.width, canvas.height] = pixels;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.font = '11px ui-monospace, monospace';
  ctx.textAlign = "left";
  return {ctx, width, height};
}

function line(ctx, points, color, width = 1) {
  ctx.beginPath();
  let drawing = false;
  points.forEach(point => {
    if (point == null) drawing = false;
    else if (drawing) ctx.lineTo(...point);
    else {
      ctx.moveTo(...point);
      drawing = true;
    }
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
}

function dot(ctx, x, y, radius, color) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, 2 * Math.PI);
  ctx.fillStyle = color;
  ctx.fill();
}

function frameTime(frame) {
  const ms = Math.round(frame.seconds * 1000);
  return `${ms > 0 ? "+" : ""}${ms} ms`;
}

const axisWords = {x: ["右", "左"], y: ["上", "下"]};
function angleWords(axis, change) {
  const direction = axisWords[axis][change >= 0 ? 0 : 1];
  return Math.abs(change) < .05 ? "0.0°" : `向${direction} ${number(Math.abs(change), 1)}°`;
}

function observations(frames, tickRate) {
  const event = frames.findIndex(frame => frame.seconds === 0);
  const end = Math.max(0, event);
  const span = Math.round(.125 * tickRate);
  const start = Math.max(0, end - span);
  const change = axis => frames[end][axis] - frames[start][axis];
  const moves = ["x", "y"].filter(axis => Math.abs(change(axis)) >= .05)
    .map(axis => angleWords(axis, change(axis)));
  const before = Math.abs(Math.round(frames[start].seconds * 1000));
  const phrases = moves.length ? moves.join("、") : "在已发布的角度精度下无净转动";
  const result = [{text: `击杀前 ${before} ms 到击杀时，视角${phrases}。`, start, end}];

  const shot = frames.findLastIndex((frame, index) => frame.fire && index <= end);
  if (shot < 0) return result;
  const next = Math.min(frames.length - 1, shot + span);
  const lookback = Math.max(0, shot - span);
  const reversals = ["x", "y"].filter(axis => {
    const approach = frames[shot][axis] - frames[lookback][axis];
    const after = frames[next][axis] - frames[shot][axis];
    return approach * after < 0 && Math.min(Math.abs(approach), Math.abs(after)) >= .5;
  });
  if (reversals.length) {
    const movement = reversals.map(axis => angleWords(axis, frames[next][axis] - frames[shot][axis])).join("、");
    result.push({text: `${frameTime(frames[shot])} 开火后，视角${movement}，与开火前的转向相反。`,
      start: shot, end: next});
  }
  return result;
}

function jumpTo(start, end = start) {
  stopPlayback();
  observationRange = start === end ? null : [start, end];
  $("scrubber").value = end;
  renderCharts();
}

function renderObservations(frames) {
  const shots = frames.flatMap((frame, index) => frame.fire ? [index] : []);
  const fireTimes = $("fire-times");
  fireTimes.replaceChildren(node("strong", "开火时刻"));
  if (shots.length) {
    fireTimes.append(...shots.map(index => button(frameTime(frames[index]), () => jumpTo(index), "fire-time")));
  } else fireTimes.append(node("span", "片段内无开火标记", "muted"));
  const current = $("observations");
  current.replaceChildren(node("h3", "这段视角怎么动"));
  current.append(...observations(frames, detail.tick_rate).map(({text, start, end}) =>
    button(text, () => jumpTo(start, end), "observation")));
}

function angleChart(canvasId, frames, index, axis, extent, range) {
  const canvas = surface($(canvasId));
  if (!canvas) return;
  const {ctx, width, height} = canvas;
  const left = 49, right = width - 22, top = 9, bottom = height - (axis === "y" ? 21 : 9);
  const limit = extent ?? Math.max(1, Math.ceil(Math.max(...frames.map(frame => Math.abs(frame[axis])))));
  const x = i => left + i * (right - left) / (frames.length - 1);
  const y = value => top + (limit - value) * (bottom - top) / (2 * limit);
  const event = frames.findIndex(frame => frame.seconds === 0);
  if (range) {
    ctx.fillStyle = "#283f52";
    ctx.fillRect(x(range[0]), top, x(range[1]) - x(range[0]), bottom - top);
  }
  for (const value of [-limit, 0, limit]) {
    line(ctx, [[left, y(value)], [right, y(value)]], "#354256");
    ctx.fillStyle = "#a1aec2";
    ctx.textAlign = "right";
    ctx.fillText(`${value > 0 ? "+" : ""}${value}°`, left - 5, y(value) + 4);
  }
  ctx.setLineDash([4, 3]);
  line(ctx, [[x(event), top], [x(event), bottom]], colors.speed);
  ctx.setLineDash([]);
  frames.forEach((frame, i) => {
    if (!frame.fire) return;
    line(ctx, [[x(i), top + 4], [x(i), bottom]], "#ff9b954d");
    dot(ctx, x(i), top + 4, 3, "#ff9b95");
  });
  const color = axis === "x" ? colors.geometry : colors.motion;
  line(ctx, frames.map((frame, i) => [x(i), y(frame[axis])]), color, 2);
  line(ctx, [[x(index), top], [x(index), bottom]], "#edf7ff");
  dot(ctx, x(index), y(frames[index][axis]), 3.5, color);
  if (axis === "y") {
    ctx.fillStyle = "#a1aec2";
    ctx.textAlign = "center";
    for (const i of [0, event, frames.length - 1]) {
      ctx.fillText(frameTime(frames[i]), i === 0 ? left + 12 : i === frames.length - 1 ? right - 7 : x(i), height - 5);
    }
  }
}

function trajectory(frames, index) {
  const canvas = surface($("trajectory"));
  if (!canvas) return;
  const {ctx, width, height} = canvas;
  for (let x = 12; x < width; x += 24) line(ctx, [[x, 10], [x, height - 10]], "#233044");
  for (let y = 12; y < height; y += 24) line(ctx, [[12, y], [width - 12, y]], "#233044");
  const xs = frames.map(frame => frame.x), ys = frames.map(frame => frame.y);
  const [xMin, xMax] = [Math.min(...xs), Math.max(...xs)];
  const [yMin, yMax] = [Math.min(...ys), Math.max(...ys)];
  const scale = Math.min((width - 48) / Math.max(1, xMax - xMin), (height - 40) / Math.max(1, yMax - yMin));
  const points = frames.map(frame => [
    width / 2 + (frame.x - (xMin + xMax) / 2) * scale,
    height / 2 - (frame.y - (yMin + yMax) / 2) * scale,
  ]);
  line(ctx, points, "#576d81", 2);
  line(ctx, points.slice(0, index + 1), colors.geometry, 2);
  frames.forEach((frame, i) => {
    if (frame.fire) dot(ctx, ...points[i], 3, "#ff9b95");
  });
  dot(ctx, ...points[frames.findIndex(frame => frame.tick === detail.event_tick)], 4, colors.speed);
  dot(ctx, ...points[index], 5, "#edf7ff");
  ctx.fillStyle = "#a1aec2";
  ctx.fillText(`Δ yaw ${number(frames[index].x, 1)}°   Δ pitch ${number(frames[index].y, 1)}°`, 12, height - 10);
}

function timeline(frames, index) {
  const canvas = surface($("timeline"));
  if (!canvas) return;
  const {ctx, width, height} = canvas;
  const values = frames.map(frame => frame[$("channel").value]);
  const valid = values.filter(value => value != null);
  const min = Math.min(0, ...valid), max = Math.max(0.01, ...valid);
  const left = 46, right = width - 13, top = 12, bottom = height - 24;
  const x = i => left + i * (right - left) / (frames.length - 1);
  const y = value => bottom - (value - min) / (max - min) * (bottom - top);
  if (activeEvidence) {
    const [start, end] = phaseRanges[activeEvidence.split(".")[0]];
    ctx.fillStyle = "#284653";
    ctx.fillRect(x(start), top, x(end - 1) - x(start), bottom - top);
  }
  const eventIndex = frames.findIndex(frame => frame.tick === detail.event_tick);
  [min, max].forEach(value => {
    line(ctx, [[left, y(value)], [right, y(value)]], "#354256");
    ctx.fillStyle = "#a1aec2";
    ctx.textAlign = "right";
    ctx.fillText(Math.abs(value) > 9999 ? value.toExponential(1) : number(value, 0), left - 5, y(value) + 4);
  });
  line(ctx, [[x(eventIndex), top], [x(eventIndex), bottom]], colors.speed);
  frames.forEach((frame, i) => {
    if (frame.fire) dot(ctx, x(i), top + 2, 3, "#ff9b95");
  });
  line(ctx, values.map((value, i) => value == null ? null : [x(i), y(value)]), colors.geometry, 2);
  line(ctx, [[x(index), top], [x(index), bottom]], "#edf7ff");
  ctx.fillStyle = "#a1aec2";
  ctx.textAlign = "center";
  for (const i of [0, eventIndex, frames.length - 1]) {
    const position = i === frames.length - 1 ? right - 16 : x(i);
    ctx.fillText(`${Math.round(frames[i].seconds * 1000)} ms`, position, height - 6);
  }
}

function renderCharts() {
  if (!detail?.frames || $("review-view").hidden) return;
  const index = Number($("scrubber").value);
  const frame = detail.frames[index];
  $("frame-info").textContent = `${frameTime(frame)} · 水平 ${angleWords("x", frame.x)} · 垂直 ${angleWords("y", frame.y)}`;
  angleChart("horizontal-angle", detail.frames, index, "x", null, observationRange);
  angleChart("vertical-angle", detail.frames, index, "y", null, observationRange);
  if ($("technical").open) {
    trajectory(detail.frames, index);
    timeline(detail.frames, index);
  }
}

function renderComparison() {
  if (!comparison || !$("label-comparison").open || $("review-view").hidden) return;
  const index = Number($("comparison-time").value);
  $("comparison-clock").textContent = frameTime(comparison.normal.frames[index]);
  for (const axis of ["x", "y"]) {
    const limit = Math.max(1, Math.ceil(Math.max(...Object.values(comparison)
      .flatMap(result => result.frames.map(frame => Math.abs(frame[axis]))))));
    for (const [key, result] of Object.entries(comparison)) {
      angleChart(`comparison-${key}-${axis}`, result.frames, index, axis, limit);
    }
  }
}

function clearComparison() {
  ++comparisonRequest;
  comparison = null;
  $("comparison-match").textContent = "";
  $("comparison-caption").textContent = "加载两段实录…";
  for (const key of ["normal", "positive"]) {
    $(`comparison-${key}-note`).textContent = "";
    for (const axis of ["x", "y"]) $(`comparison-${key}-${axis}`).hidden = true;
  }
  $("comparison-time").disabled = true;
  $("comparison-values").replaceChildren();
  $("comparison-reference").replaceChildren();
}

function referenceWindow(item, primary, index) {
  const tick = primary.events[index];
  const ordinal = primary.ordinals?.[index] ?? index + 1;
  const distances = item.events.map((event, i) => item.match === primary.match
    ? Math.abs(event - tick) : Math.abs((item.ordinals?.[i] ?? i + 1) - ordinal));
  return distances.indexOf(Math.min(...distances));
}

async function loadComparison() {
  clearComparison();
  const id = comparisonRequest;
  if (!detail) return;
  const primary = selected;
  const current = detail;
  const eligible = cases.filter(item => item.label === 1 - primary.label && item.valid === item.events.length);
  const indexed = eligible.map(item => ({item, index: referenceWindow(item, primary, windowIndex)}));
  const sameMatch = indexed.filter(({item}) => item.match === primary.match);
  const currentTick = primary.events[windowIndex];
  sameMatch.sort((a, b) => Math.abs(a.item.events[a.index] - currentTick) - Math.abs(b.item.events[b.index] - currentTick));
  const match = sameMatch[0] ?? indexed.find(({item}) => item.ordinals?.includes(killOrdinal(windowIndex))) ?? indexed[0];
  const peer = match?.item;
  if (primary.label == null || !current.frames || !peer) {
    $("comparison-caption").textContent = "当前片段没有可用的相反标签对照。";
    return;
  }
  try {
    const model = $("model").value;
    const peerIndex = match.index;
    const primaryOrdinal = killOrdinal(windowIndex);
    const peerResult = await get(`/api/cases/${peer.id}?model=${model}&window=${peerIndex}`);
    if (id !== comparisonRequest) return;
    comparison = {
      normal: {...current, match: primary.match, ordinal: primaryOrdinal},
      positive: {...peerResult, match: peer.match, ordinal: peer.ordinals?.[peerIndex] ?? peerIndex + 1},
    };
    $("comparison-normal-title").textContent = `当前片段 · 整场标为${labelText(primary.label)}`;
    $("comparison-positive-title").textContent = `对照片段 · 整场标为${labelText(peer.label)}`;
    for (const [key, result] of Object.entries(comparison)) {
      $(`comparison-${key}-note`).textContent = `场次 ${result.match} · 第 ${result.ordinal} 次击杀。 ${observations(result.frames, result.tick_rate)[0].text}`;
      for (const axis of ["x", "y"]) $(`comparison-${key}-${axis}`).hidden = false;
    }
    $("comparison-time").disabled = false;
    $("comparison-match").textContent = comparison.normal.match === comparison.positive.match
      ? "两段来自同一场比赛。对照取时间最近、标签相反的玩家片段，仍可能是不同交战。"
      : "两段来自不同比赛。这里用于观察外观差异，无法控制敌人位置、武器和交战条件。";
    $("comparison-time").value = comparison.normal.frames.findIndex(frame => frame.seconds === 0);
    $("comparison-caption").textContent = "青色是左右转向，紫色是上下转向，红点是开火。下表把两段击杀附近的动作换成同单位的测量值。";
    renderBehaviorStats(current, peerResult);
    renderComparison();
  } catch (failure) {
    if (id === comparisonRequest) $("comparison-caption").textContent = failure.message;
  }
}

function renderBehaviorStats(current, peer) {
  const keys = ["event.vy.rms", "event.turn.rms", "event.path.efficiency"];
  const display = key => {
    const [, feature, stat] = key.split(".");
    return `${featureNames[feature]}${stat === "rms" ? " RMS" : ""} ${featureUnits[feature]}`;
  };
  const rows = keys.map(key => {
    const left = current.feature_values?.[key], right = peer.feature_values?.[key];
    return [display(key), number(left), number(right), left == null || right == null ? "—" : signed(left - right)];
  });
  $("comparison-values").replaceChildren(table(["击杀附近（−234 至 +125 ms）", "当前片段", "对照片段", "当前减对照"], rows));
  const key = keys[0];
  const left = current.feature_values?.[key], right = peer.feature_values?.[key];
  if (left != null && right != null) {
    const delta = left - right;
    const statement = Math.abs(delta) < .005 ? "两段的垂直速度 RMS 相同（保留两位小数）。"
      : `当前片段的垂直速度 RMS 比对照${delta > 0 ? "高" : "低"} ${number(Math.abs(delta))} °/s。这描述了上下转动的幅度。`;
    $("comparison-values").prepend(node("p", statement, "small muted"));
  }
  const reference = $("comparison-reference");
  if (!current.reference) return;
  const groupText = group => `${number(group.median)} [${number(group.q1)}, ${number(group.q3)}]（${group.count} 例）`;
  const overlap = current.reference.filter(({groups: g}) =>
    Math.max(g[0].q1, g[1].q1) <= Math.min(g[0].q3, g[1].q3)).length;
  reference.replaceChildren(node("h3", "测试集两组通常是什么范围"),
    node("p", `每个玩家单场先对有效窗口取平均，再计算各组的中位数和中间 50% 区间。下列 ${overlap}/${current.reference.length} 项的中间区间重叠。这些区间描述样本分布，个别片段的差异不能当作整组的判别规则。`, "small muted"),
    table(["每个玩家单场的均值", "本案", "正常组 中位数 [Q1, Q3]", "作弊组 中位数 [Q1, Q3]"],
      current.reference.map(row => [display(row.key), number(row.value), groupText(row.groups[0]), groupText(row.groups[1])])));
}

function stopPlayback() {
  clearInterval(timer);
  timer = null;
  $("play").textContent = "播放";
}

function table(headings, rows) {
  const result = node("table", "");
  const head = result.createTHead().insertRow();
  headings.forEach(label => {
    const th = node("th", label);
    th.scope = "col";
    head.append(th);
  });
  const body = result.createTBody();
  rows.forEach(row => {
    const tr = body.insertRow();
    row.forEach(value => { tr.insertCell().textContent = value; });
  });
  return result;
}

function renderEvaluation() {
  const splitNames = {train: "训练集", validation: "验证集", test: "测试集"};
  $("partition-list").replaceChildren(...Object.entries(study.partitions).map(([key, split]) => {
    const card = node("div", "", "panel partition");
    card.append(node("span", splitNames[key], "muted small"), node("strong", `${split.cases} 个案件`),
      node("span", `${split.matches} 场 · ${split.positive} 个阳性`, "muted small"));
    return card;
  }));
  const metricsRows = [], cohortRows = [];
  for (const [model, metrics] of Object.entries(study.metrics)) {
    const {test, validation, cohorts} = metrics;
    metricsRows.push([modelNames[model], percent(validation.fpr), percent(test.fpr),
      percent(test.recall), percent(test.precision), number(test.ap, 3),
      `${test.tp} / ${test.fp} / ${test.fn} / ${test.tn}`]);
    for (const [cohort, result] of Object.entries(cohorts)) {
      cohortRows.push([modelNames[model], study.synthetic ? labels[cohort] : cohort,
        result.fp + result.tn, result.fp, percent(result.fpr)]);
    }
  }
  $("metric-table").replaceChildren(table(["模型", "验证 FPR", "测试 FPR", "阳性召回", "精确率", "AP", "TP / FP / FN / TN"], metricsRows));
  $("cohort-table").replaceChildren(table(["模型", "分组", "阴性数", "误报数", "FPR"], cohortRows));
  const excluded = study.player_disjoint ? ` · 排除跨集合玩家的 ${study.excluded_overlapping_cases} 起案件` : "";
  $("split-details").textContent = `跨集合重复玩家 ${study.cross_split_players} 名${excluded} · 无可用窗口的带标签案件 ${study.skipped_labeled} 起`;
  $("pr-legend").replaceChildren(...Object.keys(modelNames).map(model => {
    const item = node("span", "");
    const icon = node("i", "", "legend-dot");
    icon.style.background = colors[model];
    item.append(icon, modelNames[model]);
    return item;
  }));
  prevalence();
  drawPR();
}

function drawPR() {
  const canvas = surface($("pr-chart"));
  if (!canvas || !study) return;
  const {ctx, width, height} = canvas;
  const x = value => 44 + (width - 66) * value;
  const y = value => height - 26 - (height - 43) * value;
  ctx.fillStyle = "#a1aec2";
  for (const tick of [0, .25, .5, .75, 1]) {
    line(ctx, [[x(0), y(tick)], [x(1), y(tick)]], "#354256");
    line(ctx, [[x(tick), y(0)], [x(tick), y(1)]], "#354256");
    ctx.fillText(number(tick, 2), x(0) - 32, y(tick) + 4);
    ctx.fillText(number(tick, 2), x(tick) - 11, height - 7);
  }
  for (const [model, {test}] of Object.entries(study.metrics)) {
    line(ctx, test.pr.map(([recall, precision]) => [x(recall), y(precision)]), colors[model], 2);
  }
}

function prevalence() {
  const rate = Number($("prevalence").value) / 100;
  const tp = 10000 * rate * .90, fp = 10000 * (1 - rate) * .041;
  $("base-value").textContent = percent(rate);
  $("load-estimate").textContent = `预计正确检出 ${Math.round(tp)} 人、误报 ${Math.round(fp)} 人。待复核人群的阳性占比约 ${percent(tp / (tp + fp))}。`;
}

const sampleMs = 1000 / 64;
const clickFrame = 63;
const sampleCount = 96;
const capturePositions = [[75, 32], [24, 69], [77, 70], [25, 32]];
let capture, captureTimer, trial = 0, humanFrames;

function resetCapture(message) {
  clearTimeout(captureTimer);
  capture = null;
  const target = $("capture-target");
  target.style.left = target.style.top = "50%";
  target.classList.remove("armed");
  target.textContent = "起点";
  target.setAttribute("aria-label", "开始鼠标采样");
  $("capture-status").textContent = message || "用鼠标点击中央的起点，等目标出现后移动鼠标并点击它。";
}

function recordPointer(event) {
  const {left, bottom} = $("capture-pad").getBoundingClientRect();
  capture.events.push({time: performance.now(), x: event.clientX - left, y: bottom - event.clientY});
}

function resampleMouse(events, clickTime) {
  let cursor = 0;
  return Array.from({length: sampleCount}, (_, index) => {
    const seconds = (index - clickFrame) / 64;
    const time = clickTime + seconds * 1000;
    while (cursor + 1 < events.length && events[cursor + 1].time <= time + 0.000001) cursor++;
    const {x, y} = events[cursor];
    return {x, y, seconds};
  });
}

function compareStats(frames) {
  const speeds = [0];
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1], b = frames[i];
    speeds.push(Math.hypot(b.x - a.x, b.y - a.y) * 64);
  }
  const last = frames.at(-1);
  const distance = Math.hypot(last.x - frames[0].x, last.y - frames[0].y);
  const path = speeds.reduce((sum, speed) => sum + speed, 0) / 64;
  const peak = Math.max(...speeds);
  return {speeds, peak, efficiency: path ? distance / path : null};
}

function drawSample(canvas, frames, color) {
  if (!frames) return;
  const plot = surface(canvas);
  if (!plot) return;
  const {ctx, width, height} = plot;
  const {speeds, peak} = compareStats(frames);
  const left = 38, right = width - 19;
  const xs = frames.map(point => point.x), ys = frames.map(point => point.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const scale = Math.min((right - left - 14) / Math.max(1, maxX - minX), 68 / Math.max(1, maxY - minY));
  const points = frames.map(({x, y}) => [
    (left + right) / 2 + (x - (minX + maxX) / 2) * scale,
    62 - (y - (minY + maxY) / 2) * scale,
  ]);
  ctx.fillStyle = "#a1aec2";
  ctx.fillText("相对轨迹", left, 15);
  line(ctx, points, color, 2);
  dot(ctx, ...points[0], 3, "#a1aec2");
  dot(ctx, ...points[clickFrame], 4, colors.speed);
  const top = 134, bottom = height - 26;
  const x = index => left + index * (right - left) / (frames.length - 1);
  ctx.fillStyle = "#a1aec2";
  ctx.fillText("相对速度", left, 118);
  for (const [value, y] of [["100", top], ["0", bottom]]) {
    line(ctx, [[left, y], [right, y]], "#354256");
    ctx.fillText(value, 8, y + 4);
  }
  line(ctx, [[x(clickFrame), top], [x(clickFrame), bottom]], colors.speed);
  line(ctx, speeds.map((speed, i) => [x(i), bottom - (peak ? speed / peak : 0) * (bottom - top)]), color, 2);
  ctx.textAlign = "center";
  ctx.fillText("−984 ms", left + 13, height - 7);
  ctx.fillText("0 ms", x(clickFrame), height - 7);
  ctx.fillText("+500 ms", right - 8, height - 7);
}

function drawClickSample() {
  drawSample($("human-chart"), humanFrames, colors.geometry);
}

$("capture-target").onclick = event => {
  if (!event.detail || (event.pointerType && event.pointerType !== "mouse")) {
    if (!capture) resetCapture("请用鼠标或触控板点击中央起点。");
    return;
  }
  if (!capture) {
    capture = {state: "waiting", events: []};
    recordPointer(event);
    $("capture-status").textContent = "保持鼠标在采样区，等待目标出现…";
    captureTimer = setTimeout(() => {
      const [x, y] = capturePositions[trial++ % capturePositions.length];
      capture.state = "aiming";
      $("capture-target").style.left = `${x}%`;
      $("capture-target").style.top = `${y}%`;
      $("capture-target").classList.add("armed");
      $("capture-target").textContent = "";
      $("capture-target").setAttribute("aria-label", "点击瞄准目标");
      $("capture-status").textContent = "移动鼠标并点击亮起的目标。";
      captureTimer = setTimeout(() => resetCapture("本轮已超时。点击中央起点重试。"), 12000);
    }, 1050);
  } else if (capture.state === "aiming") {
    clearTimeout(captureTimer);
    recordPointer(event);
    const clickTime = capture.events.at(-1).time;
    capture.state = "finishing";
    $("capture-status").textContent = "点击已记录，请在区域内再停留半秒…";
    captureTimer = setTimeout(() => {
      humanFrames = resampleMouse(capture.events, clickTime);
      const {peak, efficiency} = compareStats(humanFrames);
      $("human-summary").textContent = `本轮 · 96 个采样点 · 峰值 ${number(peak, 0)} CSS 像素/秒 · 路径效率 ${number(efficiency)}`;
      $("click-result").hidden = false;
      resetCapture("已采到一段真人轨迹。查看下方轨迹，或再试一次。");
      drawClickSample();
    }, sampleMs * (sampleCount - clickFrame - 1));
  }
};
$("capture-pad").onpointermove = event => {
  if (capture && event.pointerType === "mouse") recordPointer(event);
};
$("capture-pad").onpointerleave = () => {
  if (capture) resetCapture("鼠标离开了采样区，本轮结束。点击中央起点重试。");
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden && capture) resetCapture("页面切到后台，本轮结束。点击中央起点重试。");
});

const trackingHz = 64;
const trackingSeconds = 12;
const targetRadius = 2.5;
const movingTargetSpeed = 5;
const radians = Math.PI / 180;
const world = $("tracking-world");
let tracking, trackingResult, trackingLockPending = false, trackingTask = "tracking";
const scenarioRuns = new Map();
let scenario = makeScenario("通用", "通用场景");

function makeScenario(key, label) {
  let seed = 2166136261;
  for (const char of key) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619) >>> 0;
  const signature = seed.toString(16).toUpperCase().padStart(8, "0");
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const direction = random() < .5 ? -1 : 1;
  const spawn = (64 + Math.floor(random() * 33)) / trackingHz;
  const initialYaw = direction * -(14 + random() * 8);
  const turns = [3.125, 5.5, 8.125, 10.25].map(time => time + (Math.floor(random() * 25) - 12) / trackingHz);
  const path = [[spawn, initialYaw], [spawn + .5, initialYaw],
    ...turns.map((time, i) => [time, direction * (-1) ** i * (19 + random() * 10)]),
    [trackingSeconds, direction * (9 + random() * 7)]];
  return {key, label, signature, spawn, turns, path, pitch: 3 + random() * 3};
}

function targetAt(seconds) {
  if (seconds < scenario.spawn) return null;
  const path = scenario.path;
  const nextIndex = path.findIndex(([time]) => time > seconds);
  const [before, next] = nextIndex < 0 ? path.slice(-2) : path.slice(nextIndex - 1, nextIndex + 1);
  const fraction = (seconds - before[0]) / (next[0] - before[0]);
  const yaw = before[1] + (next[1] - before[1]) * fraction;
  return {yaw, pitch: scenario.pitch * Math.cos((seconds - scenario.spawn) * 1.85)};
}

function renderWorld(yaw, pitch, target) {
  const plot = surface(world);
  if (!plot) return;
  const {ctx, width, height} = plot;
  const focal = Math.min(width / 2, height);
  const sinPitch = Math.sin(pitch * radians), cosPitch = Math.cos(pitch * radians);
  function project(heading, elevation) {
    const delta = (heading - yaw) * radians, elevationRad = elevation * radians;
    const y = Math.sin(elevationRad), forward = Math.cos(elevationRad) * Math.cos(delta);
    const depth = y * sinPitch + forward * cosPitch;
    if (depth < 0.15) return null;
    return [width / 2 + focal * Math.cos(elevationRad) * Math.sin(delta) / depth,
      height / 2 - focal * (y * cosPitch - forward * sinPitch) / depth];
  }
  ctx.fillStyle = "#0e1723";
  ctx.fillRect(0, 0, width, height);
  const headings = Array.from({length: 33}, (_, i) => -80 + i * 5);
  const elevations = Array.from({length: 25}, (_, i) => -60 + i * 5);
  for (const elevation of elevations.filter(value => value % 10 === 0)) {
    line(ctx, headings.map(heading => project(heading, elevation)), elevation ? "#25354a" : "#3e5470");
  }
  for (const heading of headings.filter(value => value % 10 === 0)) {
    line(ctx, elevations.map(elevation => project(heading, elevation)), "#25354a");
  }
  const point = target && project(target.yaw, target.pitch);
  if (point && point[0] >= 0 && point[0] <= width && point[1] >= 0 && point[1] <= height) {
    const radius = focal * Math.tan(targetRadius * radians);
    dot(ctx, ...point, radius, "#ff6d6d29");
    ctx.strokeStyle = "#ff8e87";
    ctx.lineWidth = 2;
    ctx.stroke();
    dot(ctx, point[0], point[1] - radius * .45, Math.max(2, radius * .19), "#ffc1ba");
    line(ctx, [[point[0], point[1] - radius * .2], [point[0], point[1] + radius * .3],
      [point[0] - radius * .24, point[1] + radius * .7], null,
      [point[0], point[1] + radius * .3], [point[0] + radius * .24, point[1] + radius * .7],
      null, [point[0] - radius * .35, point[1]], [point[0] + radius * .35, point[1]]], "#ffc1ba", 1.4);
  } else if (target) {
    ctx.fillStyle = colors.speed;
    const direction = point && (point[1] < 0 || point[1] > height)
      ? (point[1] < 0 ? "↑" : "↓") : (target.yaw > yaw ? "→" : "←");
    ctx.fillText(`${direction} 目标已出视野`, 12, 20);
  }
  const cx = width / 2, cy = height / 2;
  line(ctx, [[cx - 9, cy], [cx - 3, cy], null, [cx + 3, cy], [cx + 9, cy],
    null, [cx, cy - 9], [cx, cy - 3], null, [cx, cy + 3], [cx, cy + 9]], "#edf7ff", 1.5);
  dot(ctx, cx, cy, 1.5, "#edf7ff");
}

function captureTrackingUntil(now) {
  const {start, frames} = tracking;
  const count = Math.min(trackingSeconds * trackingHz, Math.floor((now - start) / 1000 * trackingHz));
  for (let i = frames.length; i <= count; i++) {
    const seconds = i / trackingHz;
    frames.push(aimFrame(seconds, tracking.yaw, tracking.pitch, frames.at(-1)));
  }
}

function angularDistance(a, b) {
  const ap = a.pitch * radians, bp = b.pitch * radians;
  const cosine = Math.sin(ap) * Math.sin(bp) + Math.cos(ap) * Math.cos(bp) * Math.cos((a.yaw - b.yaw) * radians);
  return Math.acos(Math.max(-1, Math.min(1, cosine))) / radians;
}

function aimFrame(seconds, yaw, pitch, prior) {
  const target = targetAt(seconds);
  const error = target ? angularDistance(target, {yaw, pitch}) : null;
  const moving = target && prior?.target && angularDistance(target, prior.target) * trackingHz >= movingTargetSpeed;
  const followSeconds = moving && error <= targetRadius && prior.error <= targetRadius
    ? prior.followSeconds + 1 / trackingHz : 0;
  return {seconds, yaw, pitch, target, error, followSeconds};
}

function automaticTrial() {
  let yaw = 0, pitch = 0;
  const frames = [];
  for (let i = 0; i <= trackingSeconds * trackingHz; i++) {
    const seconds = i / trackingHz;
    const target = targetAt(seconds);
    if (target && seconds >= scenario.spawn + .125) {
      yaw += (target.yaw - yaw) * .35;
      pitch += (target.pitch - pitch) * .35;
    }
    frames.push(aimFrame(seconds, yaw, pitch, frames.at(-1)));
  }
  return frames;
}

function trackingReadout(frame) {
  const clock = `实验时刻 ${number(frame.seconds, 2)} / ${trackingSeconds} 秒`;
  const metrics = frame.target ? `准星偏差 ${number(frame.error, 2)}° · 移动目标连续跟住 ${number(frame.followSeconds, 2)} 秒`
    : "目标未出现 · 准星偏差 — · 移动目标连续跟住 —";
  $("tracking-readout").textContent = `${clock} · ${metrics}`;
}

function moveTracking(dx, dy) {
  captureTrackingUntil(performance.now());
  tracking.yaw = Math.max(-75, Math.min(75, tracking.yaw + dx * .13));
  tracking.pitch = Math.max(-45, Math.min(45, tracking.pitch - dy * .13));
}

function stopTracking(message) {
  if (tracking) cancelAnimationFrame(tracking.raf);
  tracking = null;
  trackingLockPending = false;
  if (document.pointerLockElement === world) document.exitPointerLock();
  $("tracking-actions").hidden = false;
  $("tracking-input").disabled = false;
  $("tracking-status").textContent = message;
}

function beginTracking(mode) {
  const start = performance.now();
  tracking = {start, lastFrame: start, mode, yaw: 0, pitch: 0, frames: []};
  if (mode === "auto") tracking.frames = automaticTrial();
  else captureTrackingUntil(start);
  $("tracking-actions").hidden = true;
  $("tracking-input").disabled = true;
  $("tracking-results").hidden = true;
  $("tracking-status").textContent = "等待敌人出现。";
  trackingReadout(tracking.frames[0]);
  tracking.raf = requestAnimationFrame(trackFrame);
}

function trackFrame() {
  const now = performance.now();
  if (now - tracking.lastFrame > 450) {
    stopTracking("画面长时间未刷新，本轮已取消。请重试。");
    return;
  }
  tracking.lastFrame = now;
  if (tracking.mode !== "auto") captureTrackingUntil(now);
  const seconds = Math.min(trackingSeconds, (now - tracking.start) / 1000);
  $("tracking-progress").value = seconds;
  const frame = tracking.frames[Math.floor(seconds * trackingHz)];
  renderWorld(frame.yaw, frame.pitch, frame.target);
  trackingReadout(frame);
  narrateTracking(frame, tracking.mode);
  if (seconds >= trackingSeconds) {
    trackingResult = {frames: tracking.frames, mode: tracking.mode};
    const runs = scenarioRuns.get(scenario.key) ?? {};
    runs[tracking.mode === "auto" ? "auto" : "human"] = trackingResult;
    scenarioRuns.set(scenario.key, runs);
    stopTracking("本轮采样完成。拖动下方时间轴或点击换向记录回看。");
    renderTrackingResult();
  } else tracking.raf = requestAnimationFrame(trackFrame);
}

function narrateTracking(frame, mode) {
  const turn = scenario.turns.findIndex(time => frame.seconds >= time && frame.seconds < time + .4);
  let description = "等待敌人出现在视野中。";
  if (turn >= 0) description = `敌人第 ${turn + 1} 次换向，观察准星何时跟上。`;
  else if (frame.target) {
    if (mode === "auto" && frame.seconds < scenario.spawn + .125) description = "敌人已出现。自动样本正在经过预设的 125 ms 延迟。";
    else if (frame.error <= targetRadius) description = "准星在 2.5° 范围内。用下方的实时偏差读数查看准星与目标中心还差多少。";
    else description = mode === "auto" ? "自动样本正在把视角转向目标。" :
      mode === "drag" ? "按住画面并拖动，把准星对准红色敌人。" : "移动鼠标，把准星对准红色敌人。";
  }
  const status = $("tracking-status");
  if (status.textContent !== description) status.textContent = description;
}

function turnSummary(frames, start, end) {
  const before = frames[start - 1].error <= targetRadius;
  const outside = before ? frames.findIndex(({error}, i) => i >= start && i < end && error > targetRadius) : start - 1;
  if (outside < 0) return "始终跟上";
  const hold = Math.ceil(.15 * trackingHz);
  let stable = 0;
  for (let i = outside + 1; i < end; i++) {
    stable = frames[i].error <= targetRadius ? stable + 1 : 0;
    if (stable > hold) {
      const delay = (i - hold - start) / trackingHz;
      const prefix = before ? "" : "换向前已偏离 · ";
      return delay ? `${prefix}${Math.round(delay * 1000)} ms 后重新跟上` : `${prefix}从换向时起持续跟上`;
    }
  }
  return `${before ? "" : "换向前已偏离 · "}观察窗内未恢复`;
}

function trackingMeasures(frames) {
  const start = frames.findIndex(frame => frame.target);
  const visible = frames.slice(start);
  const errors = visible.map(frame => frame.error).sort((a, b) => a - b);
  const hold = Math.ceil(.15 * trackingHz);
  let stable = 0, acquisition = null;
  for (let i = 0; i < visible.length; i++) {
    stable = visible[i].error <= targetRadius ? stable + 1 : 0;
    if (stable > hold) {
      acquisition = Math.round((i - hold) * 1000 / trackingHz);
      break;
    }
  }
  const middle = Math.floor(errors.length / 2);
  const median = errors.length % 2 ? errors[middle] : (errors[middle - 1] + errors[middle]) / 2;
  const longest = Math.max(...visible.map(frame => frame.followSeconds));
  return [acquisition == null ? "未持续跟上" : `${acquisition} ms`,
    `${number(median, 2)}°`, percent(errors.filter(error => error <= targetRadius).length / errors.length),
    `${number(longest, 2)} 秒`];
}

function renderTrackingResult() {
  const {frames, mode} = trackingResult;
  const runs = scenarioRuns.get(scenario.key);
  const picker = $("tracking-result-mode");
  for (const option of picker.options) option.disabled = !runs[option.value];
  picker.value = mode === "auto" ? "auto" : "human";
  $("tracking-summary").textContent = `场景 ${scenario.signature} · 64 次采样/秒 · 敌人在 ${number(scenario.spawn)} 秒出现`;
  const rows = [["自动瞄准（固定规则）", runs.auto], ["真人瞄准", runs.human]];
  $("tracking-metrics").replaceChildren(table(["控制条件", "首次跟上时间", "中位偏差", "目标内占比", "移动时最长连续跟随"],
    rows.map(([label, run]) => [run?.mode === "drag" ? label + "（拖动）" : label,
      ...(run ? trackingMeasures(run.frames) : ["尚未完成", "—", "—", "—"])])));
  const jump = (name, time) => button(name, () => {
    $("tracking-scrub").value = time * trackingHz;
    drawTrackingResult();
  });
  $("tracking-turns").replaceChildren(jump("敌人出现", scenario.spawn), ...scenario.turns.map((time, index) => {
    const start = time * trackingHz;
    const end = Math.min((scenario.turns[index + 1] || trackingSeconds) * trackingHz, start + 1.75 * trackingHz);
    return jump(`换向 ${index + 1} · ${number(time, 2)} s · ${turnSummary(frames, start, end)}`, time);
  }));
  $("tracking-scrub").value = scenario.spawn * trackingHz;
  $("tracking-results").hidden = false;
  drawTrackingResult();
}

function drawTrackingResult() {
  if (!trackingResult || $("tracking-results").hidden || $("human-view").hidden || trackingTask !== "tracking") return;
  const plot = surface($("tracking-traces"));
  if (!plot) return;
  const {frames} = trackingResult;
  const {ctx, width, height} = plot;
  const frame = frames[Number($("tracking-scrub").value)];
  $("tracking-frame").textContent = `${number(frame.seconds)} s · ${frame.error == null ? "目标未出现" : `偏差 ${number(frame.error, 1)}°`}`;
  const left = 38, right = width - 15, middle = height * .57, bottom = height - 22;
  const x = seconds => left + seconds / trackingSeconds * (right - left);
  const allFrames = Object.values(scenarioRuns.get(scenario.key)).flatMap(run => run.frames);
  const yawMax = Math.max(30, ...allFrames.map(frame => Math.abs(frame.yaw)));
  const angle = value => 10 + (yawMax - value) / (2 * yawMax) * (middle - 24);
  const errorMax = Math.max(5, ...allFrames.map(frame => frame.error ?? 0));
  const errorY = value => bottom - value / errorMax * (bottom - middle - 8);
  ctx.fillStyle = "#a1aec2";
  for (const [value, y] of [[yawMax, angle(yawMax)], [0, angle(0)], [-yawMax, angle(-yawMax)],
    [errorMax, errorY(errorMax)], [0, bottom]]) {
    line(ctx, [[left, y], [right, y]], "#354256");
    ctx.fillText(`${number(value, 0)}°`, 4, y + 4);
  }
  ctx.setLineDash([4, 4]);
  for (const time of scenario.turns) line(ctx, [[x(time), 9], [x(time), bottom]], "#8295ac");
  line(ctx, [[x(scenario.spawn), 9], [x(scenario.spawn), bottom]], colors.speed);
  line(ctx, [[left, errorY(targetRadius)], [right, errorY(targetRadius)]], "#8b6d49");
  ctx.setLineDash([]);
  line(ctx, frames.map(frame => frame.target ? [x(frame.seconds), angle(frame.target.yaw)] : null), colors.speed, 2);
  line(ctx, frames.map(frame => [x(frame.seconds), angle(frame.yaw)]), colors.geometry, 2);
  line(ctx, frames.map(frame => frame.error == null ? null : [x(frame.seconds), errorY(frame.error)]), colors.motion, 2);
  line(ctx, [[x(frame.seconds), 9], [x(frame.seconds), bottom]], "#edf7ff");
  for (const time of [0, 4, 8, 12]) ctx.fillText(`${time}s`, x(time) - 7, height - 5);
  if (!tracking) {
    renderWorld(frame.yaw, frame.pitch, frame.target);
    trackingReadout(frame);
  }
}

function lockFailed() {
  if (!trackingLockPending) return;
  stopTracking("当前浏览器未锁定鼠标。请切换为「按住拖动」后重试。");
}

$("tracking-start").onclick = () => {
  if (tracking || trackingLockPending) return;
  if ($("tracking-input").value === "drag") { beginTracking("drag"); return; }
  trackingLockPending = true;
  $("tracking-status").textContent = "正在锁定鼠标…";
  try {
    if (!world.requestPointerLock) { lockFailed(); return; }
    world.requestPointerLock()?.catch(lockFailed);
  } catch {
    lockFailed();
  }
};
$("tracking-auto").onclick = () => {
  if (!tracking && !trackingLockPending) beginTracking("auto");
};
$("tracking-result-mode").onchange = () => {
  trackingResult = scenarioRuns.get(scenario.key)[$("tracking-result-mode").value];
  renderTrackingResult();
};
document.addEventListener("pointerlockerror", lockFailed);
document.addEventListener("pointerlockchange", () => {
  if (document.pointerLockElement === world) {
    if (trackingLockPending) {
      trackingLockPending = false;
      beginTracking("lock");
    } else if (!tracking) document.exitPointerLock();
  } else if (tracking?.mode === "lock") stopTracking("已退出鼠标锁定，本轮未完成。");
});
document.addEventListener("mousemove", event => {
  if (tracking?.mode === "lock" && document.pointerLockElement === world) moveTracking(event.movementX, event.movementY);
});
world.onpointerdown = event => {
  if (tracking?.mode !== "drag" || tracking.drag || event.button !== 0) return;
  world.setPointerCapture(event.pointerId);
  tracking.drag = {id: event.pointerId, x: event.clientX, y: event.clientY};
};
world.onpointermove = event => {
  const drag = tracking?.drag;
  if (!drag || drag.id !== event.pointerId) return;
  moveTracking(event.clientX - drag.x, event.clientY - drag.y);
  drag.x = event.clientX;
  drag.y = event.clientY;
};
world.onlostpointercapture = event => {
  if (tracking?.drag?.id === event.pointerId) tracking.drag = null;
};
$("tracking-scrub").oninput = drawTrackingResult;
document.addEventListener("visibilitychange", () => {
  if (document.hidden && (tracking || trackingLockPending)) stopTracking("页面切到后台，本轮已取消。");
});

function aimTask(task) {
  trackingTask = task;
  if (tracking || trackingLockPending) stopTracking("本轮已取消，可以重新开始。");
  if (capture) resetCapture();
  for (const name of ["tracking", "click"]) {
    $(name + "-task").hidden = name !== task;
    $(name + "-mode").setAttribute("aria-pressed", String(name === task));
  }
  if (task === "tracking") {
    if (!$("tracking-results").hidden) drawTrackingResult();
    else renderWorld(0, 0, targetAt(0));
  } else drawClickSample();
}
$("tracking-mode").onclick = () => aimTask("tracking");
$("click-mode").onclick = () => aimTask("click");

const views = ["review", "human", "eval"];
for (const name of views) $(name + "-tab").onclick = () => view(name);
$("case-experiment").onclick = () => {
  if (!selected || !detail?.frames) return;
  const ordinal = killOrdinal(windowIndex);
  const key = `${selected.id}/${ordinal}`;
  scenario = makeScenario(key, `场次 ${selected.match} · 第 ${ordinal} 次击杀的关联实验`);
  const runs = scenarioRuns.get(key);
  trackingResult = runs?.human ?? runs?.auto;
  $("tracking-results").hidden = !trackingResult;
  $("tracking-progress").value = 0;
  trackingReadout(aimFrame(0, 0, 0));
  $("tracking-status").textContent = "目标出现后，跟住红色目标。两轮均为 12 秒，无需开火。";
  view("human");
  aimTask("tracking");
  if (trackingResult) renderTrackingResult();
};
function view(current) {
  stopPlayback();
  if (capture && current !== "human") resetCapture();
  if ((tracking || trackingLockPending) && current !== "human") stopTracking("本轮已取消，可以重新开始。");
  for (const name of views) {
    $(name + "-tab").setAttribute("aria-pressed", String(name === current));
    $(name + "-view").hidden = name !== current;
  }
  $("source").textContent = current === "human" ? "浏览器受控实验" : datasetSource();
  if (current === "review") { renderCharts(); renderComparison(); }
  if (current === "eval") drawPR();
  if (current === "human") {
    $("scenario-origin").textContent = `${scenario.label} · 场景 ${scenario.signature}`;
    if (!tracking && !capture) aimTask(trackingTask);
  }
}

function datasetSource() {
  if (!study) return "加载数据中";
  if (isOfficial()) return "5EPlay CS2 实录 · XGuardian v2";
  return study.synthetic ? "合成数据 · 离线实验" : "导入数据 · 离线实验";
}

function isOfficial() {
  return study?.source === "xguardian-v2-test-cleaned";
}

$("model").onchange = () => {
  if (!selected) return;
  renderQueue();
  pickExamples();
  loadWindow(windowIndex, true);
};
$("show-comparison").onclick = () => {
  $("label-comparison").open = true;
  $("label-comparison").scrollIntoView({block: "start"});
  $("label-comparison").querySelector("summary").focus({preventScroll: true});
};
$("label-comparison").ontoggle = () => { if ($("label-comparison").open) loadComparison(); };
$("comparison-time").oninput = renderComparison;
$("channel").onchange = renderCharts;
$("scrubber").oninput = () => { observationRange = null; stopPlayback(); renderCharts(); };
$("technical").ontoggle = renderCharts;
$("prevalence").oninput = prevalence;
$("play").onclick = () => {
  if (!detail?.frames) return;
  if (timer) { stopPlayback(); return; }
  if (observationRange) $("scrubber").value = observationRange[0];
  else if (Number($("scrubber").value) === detail.frames.length - 1) $("scrubber").value = 0;
  renderCharts();
  renderComparison();
  $("play").textContent = "暂停";
  timer = setInterval(() => {
    if (Number($("scrubber").value) >= (observationRange?.[1] ?? detail.frames.length - 1)) { stopPlayback(); return; }
    $("scrubber").value = Number($("scrubber").value) + 1;
    renderCharts();
  }, 35);
};
$("review-form").onsubmit = event => {
  event.preventDefault();
  if (!selected) return;
  try {
    localStorage.setItem(reviewKey(), JSON.stringify({decision: $("decision").value, notes: $("notes").value}));
    $("save-status").textContent = "已保存";
  } catch {
    $("save-status").textContent = "保存失败";
  }
};
window.addEventListener("resize", () => {
  if (capture) resetCapture("采样区尺寸变化，本轮结束。点击中央起点重试。");
  renderCharts();
  drawPR();
  drawClickSample();
  if (!tracking && !$("human-view").hidden && trackingTask === "tracking") {
    if (!$("tracking-results").hidden) drawTrackingResult();
    else renderWorld(0, 0, targetAt(0));
  }
});

try {
  [study, cases] = await Promise.all([get("/api/study"), get("/api/cases")]);
  if ($("human-view").hidden) $("source").textContent = datasetSource();
  $("replay-source").textContent = isOfficial() ? "根据 CS2 实录重建的视角"
    : study.synthetic ? "合成用例 · 视角回放" : "根据导入数据重建的视角";
  $("source-label-title").textContent = isOfficial() ? "论文整场标签" : "数据整场标签";
  $("label-comparison").hidden = $("show-comparison").hidden = !isOfficial();
  $("model").disabled = false;
  $("model").querySelector('option[value="motion"]').disabled = !cases.some(item => item.models?.motion);
  $("demo-context").hidden = !study.synthetic;
  renderQueue();
  renderEvaluation();
  const first = pickExamples() ?? cases[0];
  if (first) await selectCase(first);
} catch (failure) {
  error(failure.message);
}
