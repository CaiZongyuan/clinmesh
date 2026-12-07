---
name: clinmesh-research
description: Clinical Research Studio workflows for unified medical literature retrieval, PICO evidence extraction, feasibility checks, research projects and experiments, 6-gate verification bundles, Research Radar subscriptions/digests, and workspace LLM Wiki notes. Use for any /research, literature, guideline, radar, or wiki task.
domain: research
version: 1
audiences:
  - builtin-agent
  - cli-agent
roles:
  - administrator
  - outpatient-doctor
  - inpatient-doctor
  - medical-records
  - triage-nurse
  - ward-nurse
  - pharmacist
  - lab-technician
  - radiologist
spaces:
  - research
  - apps
  - chat
cliGroups:
  - research
  - retrieval
  - radar
agentTools:
  - research_search_literature
  - research_extract_evidence
  - research_check_feasibility
  - research_list_projects
  - research_get_project
  - research_create_project
  - research_create_experiment
  - research_verify_experiment
  - research_bundle_handoff
  - research_radar_feed
  - research_radar_subscriptions
  - research_radar_generate_digest
  - research_wiki_list
  - research_wiki_get
  - research_wiki_upsert
  - retrieval_search
  - retrieval_fetch
  - retrieval_retain
  - retrieval_get
references:
  - path: references/verification-gates.md
    summary: Six-gate Research Verifier checklist, exploratory-research-only clinical firewall rules, and bundle handoff invariants.
---

# ClinMesh Clinical Research, Retrieval & Radar

Run end-to-end clinical research workflows while preserving the **Clinical Knowledge Firewall** (`exploratory-research-only`): research findings, evidence cards, bundles, radar items, and LLM Wiki notes inform study design and discussion and never auto-mutate formal CDS rules or clinical orders.

## 统一医学检索与文献入库（Retrieval & Literature）

1. **优先检索本地指南与文献库**：调用 `retrieval_search`（默认 `mode: "fast"`）或 `research_search_literature` 检索已安装的临床指南、本地文库及授权外部学术源（PubMed / Europe PMC / OpenAlex / ClinicalTrials / openFDA）；传入查询词前必须保持去标识化，严禁携带患者姓名、身份证号、手机号或病历号。
2. **精读与入库**：对命中条目调用 `retrieval_fetch` / `retrieval_get` 定位原文段落，通过 `retrieval_retain` 沉淀至工作区文库，再用 `research_extract_evidence` 抽取结构化 PICO 证据卡片（标明证据等级、管辖区与原文定位）。

<!-- surface:cli-only -->
```bash
clinmesh retrieval providers
clinmesh retrieval search --query "糖尿病 SGLT2 指南" --mode fast --scenario clinical --limit 10
clinmesh retrieval fetch --pmid <pmid>
clinmesh retrieval get --item-id <id> --locator <locator>
clinmesh retrieval retain --item-id <id>
clinmesh research sources get
clinmesh research literature search "diabetic kidney disease SGLT2" --limit 10
clinmesh research literature list --limit 20
clinmesh research literature save --title "KDIGO 2024 CKD Guideline" --source-kind guideline
clinmesh research topic list
clinmesh research topic create --title "心肾代谢前沿" --query "cardiorenal SGLT2"
clinmesh research topic sync <topicId>
clinmesh research topic delete <topicId>
clinmesh research evidence list --review-status reviewed
clinmesh research evidence export-draft <evidenceId>
```
<!-- /surface:cli-only -->

## 科研课题、可行性评估、6 关校验与成果交付

执行课题全链路时先读 [6 关科研校验与交付门禁](references/verification-gates.md)：

1. **可行性与方案**：调用 `research_check_feasibility` 验证队列样本量、数据性质（区分 `observed` 与 `simulated`）与字段覆盖度；再通过 `research_create_project` 与 `research_create_experiment` 建立结构化课题与实验。
2. **6 关校验与打包**：调用 `research_verify_experiment` 运行完整 6 关校验器生成可复现 Research Bundle；存在阻断项时逐项修复，绝不跳过数据泄露或模拟数据混用检查。
3. **单向成果交付**：校验通过后通过 `research_bundle_handoff` 交付为 `/apps` 个人自定义应用草稿（`app-draft`）或 `OpenArtifact` 研究报告；交付产物一律保持个人草稿与 `exploratory-research-only` 标注。

## 前沿追踪雷达（Radar）与工作区 LLM Wiki

- **雷达订阅与简报**：用 `research_radar_feed` 读取未读前沿条目，用 `research_radar_subscriptions` 管理期刊/主题/关键词订阅，用 `research_radar_generate_digest` 生成每日或每周前沿简报。
- **LLM Wiki 知识沉淀**：用 `research_wiki_list` / `research_wiki_get` 检索既有研究笔记，用 `research_wiki_upsert` 按 `slug` 维护结构化文献综述与课题备忘（附证据来源链接，标明探索性科研层）。

<!-- surface:cli-only -->
```bash
clinmesh radar subscriptions
clinmesh radar subscribe --name "NEJM 心血管" --kind keyword-query --query "cardiorenal SGLT2" --push-mode digest
clinmesh radar sync
clinmesh radar feed --status unread --limit 20
clinmesh radar digest --period weekly
clinmesh research wiki list
clinmesh research wiki get <slug>
```
<!-- /surface:cli-only -->
