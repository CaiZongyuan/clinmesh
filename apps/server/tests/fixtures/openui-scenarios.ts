import type { ArtifactSource } from '@clinmesh/contracts/artifacts'

export interface OpenUiClinicalScenarioFixture {
  readonly id: 'vital-trend' | 'lab-comparison' | 'followup-planner'
  readonly triggerPhrase: string
  readonly callId: string
  readonly title: string
  readonly sources: readonly ArtifactSource[]
  readonly program: string
  /** Matched synthetic HTML implementation for controlled local size/parse comparison (not a live-LLM benchmark). */
  readonly equivalentHtml: string
}

export function toOpenUiScenarioToolArgs(scenario: OpenUiClinicalScenarioFixture) {
  return {
    title: scenario.title,
    program: scenario.program,
    sources: scenario.sources.map(src => ({
      kind: src.kind,
      label: src.label,
      ...(src.observedAt !== undefined ? { observedAt: src.observedAt } : {}),
      ...(src.refId !== undefined ? { refId: src.refId } : {}),
      ...(src.note !== undefined ? { note: src.note } : {}),
    })),
  }
}

export const OPENUI_CLINICAL_SCENARIOS: readonly OpenUiClinicalScenarioFixture[] = [
  {
    id: 'vital-trend',
    triggerPhrase: '生成OpenUI血压趋势',
    callId: 'call-openui-vital-trend',
    title: '近期血压与代谢监测趋势',
    sources: [
      { kind: 'vital', label: '门诊随访诊室血压 (mmHg)', observedAt: '2026-12-02T09:10:00Z' },
      { kind: 'lab', label: '糖化血红蛋白 HbA1c 6.8%', observedAt: '2026-11-29T08:30:00Z' },
    ],
    program: [
      'root = Col([heading, kpis, controls, chart, footnote], "md")',
      '$range = "30d"',
      'heading = Title("近期血压与代谢监测趋势", "md")',
      'kpis = Grid([m1, m2, m3], 3, "sm")',
      'm1 = Metric("最新收缩压", 134, "mmHg", "较基线 -18 mmHg", "success")',
      'm2 = Metric("最新舒张压", 84, "mmHg", "正常高值", "info")',
      'm3 = Metric("最新 HbA1c", 6.8, "%", "参考上限 6.5%", "warning")',
      'controls = Row([rangeSel, resetRange], "sm", true)',
      'rangeSel = Select($range, [{value: "7d", label: "近 7 天"}, {value: "30d", label: "近 30 天"}], "时间范围")',
      'resetRange = Button("恢复 30 天", Action([@Reset($range)]), "ghost")',
      'chart = Chart("收缩压与舒张压趋势", "line", $range == "7d" ? ["11-26", "11-29", "12-02"] : ["11-05", "11-12", "11-19", "11-26", "11-29", "12-02"], [{name: "收缩压", values: $range == "7d" ? [142, 138, 134] : [152, 148, 145, 142, 138, 134], colorToken: "chart-1"}, {name: "舒张压", values: $range == "7d" ? [88, 86, 84] : [94, 92, 90, 88, 86, 84], colorToken: "chart-2"}], "mmHg", 90, 140)',
      'footnote = Caption("数据来源：门诊随访体征与检验记录（仅供参考，不自动写入病历）。")',
    ].join('\n'),
    equivalentHtml: `<section style="display:flex;flex-direction:column;gap:12px;font-family:var(--font-sans,sans-serif)">
  <h3 style="margin:0;font-size:15px">近期血压与代谢监测趋势</h3>
  <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px">
    <div style="border:1px solid var(--border);border-radius:8px;padding:8px"><div style="font-size:11px;color:var(--muted-foreground)">最新收缩压</div><div style="font-size:16px;font-weight:600">134 mmHg</div><div style="font-size:11px">较基线 -18 mmHg</div></div>
    <div style="border:1px solid var(--border);border-radius:8px;padding:8px"><div style="font-size:11px;color:var(--muted-foreground)">最新舒张压</div><div style="font-size:16px;font-weight:600">84 mmHg</div><div style="font-size:11px">正常高值</div></div>
    <div style="border:1px solid var(--border);border-radius:8px;padding:8px"><div style="font-size:11px;color:var(--muted-foreground)">最新 HbA1c</div><div style="font-size:16px;font-weight:600">6.8 %</div><div style="font-size:11px">参考上限 6.5%</div></div>
  </div>
  <div style="display:flex;gap:8px;align-items:center"><label for="range">时间范围</label><select id="range"><option value="30d">近 30 天</option><option value="7d">近 7 天</option></select><button id="reset" type="button">恢复 30 天</button></div>
  <div style="height:220px;position:relative"><canvas id="bp-chart"></canvas></div>
  <p style="margin:0;font-size:11px;color:var(--muted-foreground)">数据来源：门诊随访体征与检验记录（仅供参考，不自动写入病历）。</p>
</section>
<script>
  const series = {
    '30d': { labels: ['11-05','11-12','11-19','11-26','11-29','12-02'], sbp: [152,148,145,142,138,134], dbp: [94,92,90,88,86,84] },
    '7d': { labels: ['11-26','11-29','12-02'], sbp: [142,138,134], dbp: [88,86,84] }
  };
  let chart = null;
  function render(range) {
    const d = series[range] || series['30d'];
    const ctx = document.getElementById('bp-chart');
    if (chart) chart.destroy();
    if (window.Chart && ctx) {
      chart = new window.Chart(ctx, { type: 'line', data: { labels: d.labels, datasets: [{ label: '收缩压 (mmHg)', data: d.sbp }, { label: '舒张压 (mmHg)', data: d.dbp }] }, options: { responsive: true, maintainAspectRatio: false, animation: false } });
    }
  }
  const sel = document.getElementById('range');
  sel.addEventListener('change', () => render(sel.value));
  document.getElementById('reset').addEventListener('click', () => { sel.value = '30d'; render('30d'); });
  render('30d');
</script>`,
  },
  {
    id: 'lab-comparison',
    triggerPhrase: '生成OpenUI检验对比表',
    callId: 'call-openui-lab-table',
    title: '近期检验结果对比表',
    sources: [
      { kind: 'lab', label: '血常规与炎症标志物检验单', observedAt: '2026-12-02T08:15:00Z' },
      { kind: 'lab', label: '生化与电解质复查单', observedAt: '2026-12-02T08:20:00Z' },
    ],
    program: [
      'root = Col([heading, filters, summary, table, notice], "md")',
      '$onlyAbnormal = false',
      '$category = "all"',
      '$sortOrder = "desc"',
      'heading = Title("近期检验结果对比表", "md")',
      'rowsAll = [{item: "白细胞计数 (WBC)", category: "血常规", prev: 12.4, latest: 8.9, unit: "×10^9/L", ref: "3.5–9.5", flag: "正常", abnormal: false}, {item: "超敏 C 反应蛋白 (hs-CRP)", category: "炎症指标", prev: 42.6, latest: 18.2, unit: "mg/L", ref: "0–5.0", flag: "偏高", abnormal: true}, {item: "空腹血糖 (FPG)", category: "生化代谢", prev: 7.4, latest: 6.9, unit: "mmol/L", ref: "3.9–6.1", flag: "偏高", abnormal: true}, {item: "血钾 (K+)", category: "生化代谢", prev: null, latest: 4.1, unit: "mmol/L", ref: "3.5–5.3", flag: "正常", abnormal: false}, {item: "降钙素原 (PCT)", category: "炎症指标", prev: 0.42, latest: null, unit: "ng/mL", ref: "< 0.05", flag: "待补检", abnormal: false}]',
      'catRows = $category == "all" ? rowsAll : @Filter(rowsAll, "category", "==", $category)',
      'filteredRows = $onlyAbnormal ? @Filter(catRows, "abnormal", "==", true) : catRows',
      'sortedRows = @Sort(filteredRows, "latest", $sortOrder)',
      'filters = Row([catSel, sortSel, abnCheck, resetFilter], "sm", true)',
      'catSel = Select($category, [{value: "all", label: "全部检验类别"}, {value: "炎症指标", label: "炎症指标"}, {value: "生化代谢", label: "生化代谢"}, {value: "血常规", label: "血常规"}], "检验类别")',
      'sortSel = Select($sortOrder, [{value: "desc", label: "最新值降序"}, {value: "asc", label: "最新值升序"}], "排序")',
      'abnCheck = Checkbox($onlyAbnormal, "仅看异常项")',
      'resetFilter = Button("重置筛选", Action([@Reset($category, $onlyAbnormal, $sortOrder)]), "ghost")',
      'summary = Text("当前显示 " + @Count(sortedRows) + " 项检验指标（未检出或历史缺失项明确标为暂无记录）。", "muted")',
      'table = Table([{key: "item", label: "检验项目"}, {key: "prev", label: "基线值", numeric: true}, {key: "latest", label: "最新值", numeric: true}, {key: "unit", label: "单位"}, {key: "ref", label: "参考区间"}, {key: "flag", label: "状态", align: "center"}], sortedRows, "当前筛选条件下暂无检验记录")',
      'notice = Callout("检验解读提示", "缺失项均如实显示“暂无记录”，未作插值或补零；最终临床判断请结合原始报告单。", "info")',
    ].join('\n'),
    equivalentHtml: `<section style="display:flex;flex-direction:column;gap:10px;font-family:var(--font-sans,sans-serif)">
  <h3 style="margin:0;font-size:15px">近期检验结果对比表</h3>
  <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
    <select id="cat"><option value="all">全部检验类别</option><option value="炎症指标">炎症指标</option><option value="生化代谢">生化代谢</option><option value="血常规">血常规</option></select>
    <select id="sort"><option value="desc">最新值降序</option><option value="asc">最新值升序</option></select>
    <label><input id="abn" type="checkbox" /> 仅看异常项</label>
    <button id="reset" type="button">重置筛选</button>
  </div>
  <div id="summary" style="font-size:12px;color:var(--muted-foreground)"></div>
  <table style="width:100%;border-collapse:collapse;font-size:12px">
    <thead><tr><th>检验项目</th><th>基线值</th><th>最新值</th><th>单位</th><th>参考区间</th><th>状态</th></tr></thead>
    <tbody id="tbody"></tbody>
  </table>
  <div style="border:1px solid var(--border);border-radius:8px;padding:8px;font-size:12px">检验解读提示：缺失项均如实显示“暂无记录”，未作插值或补零；最终临床判断请结合原始报告单。</div>
</section>
<script>
  const rows = [
    { item: '白细胞计数 (WBC)', category: '血常规', prev: 12.4, latest: 8.9, unit: '×10^9/L', ref: '3.5–9.5', flag: '正常', abnormal: false },
    { item: '超敏 C 反应蛋白 (hs-CRP)', category: '炎症指标', prev: 42.6, latest: 18.2, unit: 'mg/L', ref: '0–5.0', flag: '偏高', abnormal: true },
    { item: '空腹血糖 (FPG)', category: '生化代谢', prev: 7.4, latest: 6.9, unit: 'mmol/L', ref: '3.9–6.1', flag: '偏高', abnormal: true },
    { item: '血钾 (K+)', category: '生化代谢', prev: null, latest: 4.1, unit: 'mmol/L', ref: '3.5–5.3', flag: '正常', abnormal: false },
    { item: '降钙素原 (PCT)', category: '炎症指标', prev: 0.42, latest: null, unit: 'ng/mL', ref: '< 0.05', flag: '待补检', abnormal: false }
  ];
  const cat = document.getElementById('cat'), sort = document.getElementById('sort'), abn = document.getElementById('abn'), tbody = document.getElementById('tbody'), summary = document.getElementById('summary');
  function render() {
    let list = rows.filter(r => (cat.value === 'all' || r.category === cat.value) && (!abn.checked || r.abnormal));
    list.sort((a, b) => sort.value === 'desc' ? (b.latest ?? -1) - (a.latest ?? -1) : (a.latest ?? 9999) - (b.latest ?? 9999));
    summary.textContent = '当前显示 ' + list.length + ' 项检验指标（未检出或历史缺失项明确标为暂无记录）。';
    tbody.innerHTML = list.map(r => '<tr><td>' + r.item + '</td><td>' + (r.prev ?? '暂无记录') + '</td><td>' + (r.latest ?? '暂无记录') + '</td><td>' + r.unit + '</td><td>' + r.ref + '</td><td>' + r.flag + '</td></tr>').join('');
  }
  cat.addEventListener('change', render); sort.addEventListener('change', render); abn.addEventListener('change', render);
  document.getElementById('reset').addEventListener('click', () => { cat.value = 'all'; sort.value = 'desc'; abn.checked = false; render(); });
  render();
</script>`,
  },
  {
    id: 'followup-planner',
    triggerPhrase: '生成OpenUI随访规划',
    callId: 'call-openui-followup-planner',
    title: '慢病随访时间线与复查情景规划',
    sources: [
      { kind: 'document', label: '既往 3 次门诊随访病程', observedAt: '2026-12-02T09:15:00Z' },
      { kind: 'assumption', label: '复查间隔天数模拟参数（情景推演，非正式预约）' },
    ],
    program: [
      'root = Col([heading, warningBox, plannerCard, tlCard], "md")',
      '$days = 14',
      'heading = Title("慢病随访时间线与复查情景规划", "md")',
      'warningBox = Callout("情景推演说明（非正式医嘱或预约）", "以下复查节奏基于假设参数模拟，仅供医生沟通与辅助分析，不会创建真实挂号、预约或医嘱。", "warning")',
      'plannerCard = Card("复查间隔情景参数", [sliderRow, planText, btnRow], "调整随访天数预览建议重点")',
      'sliderRow = Slider($days, 7, 90, "计划复查间隔", 7, "天")',
      'planText = Text("情景假设：若于 " + $days + " 天后复诊，建议优先复核家庭血压日记" + ($days >= 28 ? "并复查肝肾功能及 HbA1c" : "并评估短期降压耐受性") + "。", "info")',
      'btnRow = Row([preset14, preset28, resetDays], "sm", true)',
      'preset14 = Button("短期 14 天", Action([@Set($days, 14)]), "secondary")',
      'preset28 = Button("常规 28 天", Action([@Set($days, 28)]), "secondary")',
      'resetDays = Button("重置默认", Action([@Reset($days)]), "ghost")',
      'tlCard = Card("既往诊疗与随访时间轴", [timeline], "按时间顺序整理")',
      'timeline = Timeline([{time: "2026-11-05", title: "门诊初诊建立慢病随访", category: "门诊", detail: "诊室血压 152/94 mmHg，启动生活方式干预与基础降压方案。", tone: "info", badge: "初诊"}, {time: "2026-11-19", title: "阶段复诊与检验复核", category: "检验", detail: "血压回落至 145/90 mmHg，hs-CRP 仍轻度升高，建议继续监测。", tone: "warning", badge: "复核"}, {time: "2026-12-02", title: "近期随访评估达标趋势", category: "随访", detail: "血压 134/84 mmHg 趋于平稳，耐受性良好。", tone: "success", badge: "平稳"}])',
    ].join('\n'),
    equivalentHtml: `<section style="display:flex;flex-direction:column;gap:12px;font-family:var(--font-sans,sans-serif)">
  <h3 style="margin:0;font-size:15px">慢病随访时间线与复查情景规划</h3>
  <div style="border:1px solid var(--warning);border-radius:8px;padding:8px;font-size:12px"><strong>情景推演说明（非正式医嘱或预约）</strong>：以下复查节奏基于假设参数模拟，仅供医生沟通与辅助分析，不会创建真实挂号、预约或医嘱。</div>
  <div style="border:1px solid var(--border);border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:8px">
    <div style="display:flex;justify-content:space-between"><span>计划复查间隔</span><strong id="days-label">14 天</strong></div>
    <input id="days-slider" type="range" min="7" max="90" step="7" value="14" />
    <p id="plan-text" style="margin:0;font-size:12px"></p>
    <div style="display:flex;gap:8px"><button id="p14" type="button">短期 14 天</button><button id="p28" type="button">常规 28 天</button><button id="reset" type="button">重置默认</button></div>
  </div>
  <ol style="margin:0;padding-left:18px;font-size:12px;display:flex;flex-direction:column;gap:6px">
    <li><strong>2026-11-05</strong> 门诊初诊建立慢病随访 — 诊室血压 152/94 mmHg，启动生活方式干预与基础降压方案。</li>
    <li><strong>2026-11-19</strong> 阶段复诊与检验复核 — 血压回落至 145/90 mmHg，hs-CRP 仍轻度升高，建议继续监测。</li>
    <li><strong>2026-12-02</strong> 近期随访评估达标趋势 — 血压 134/84 mmHg 趋于平稳，耐受性良好。</li>
  </ol>
</section>
<script>
  const slider = document.getElementById('days-slider'), label = document.getElementById('days-label'), plan = document.getElementById('plan-text');
  function update(v) {
    const n = Number(v);
    slider.value = String(n);
    label.textContent = n + ' 天';
    plan.textContent = '情景假设：若于 ' + n + ' 天后复诊，建议优先复核家庭血压日记' + (n >= 28 ? '并复查肝肾功能及 HbA1c' : '并评估短期降压耐受性') + '。';
  }
  slider.addEventListener('input', () => update(slider.value));
  document.getElementById('p14').addEventListener('click', () => update(14));
  document.getElementById('p28').addEventListener('click', () => update(28));
  document.getElementById('reset').addEventListener('click', () => update(14));
  update(14);
</script>`,
  },
] as const
