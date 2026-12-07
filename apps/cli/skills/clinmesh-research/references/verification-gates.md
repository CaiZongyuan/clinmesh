# Research Verifier 6-Gate Checklist & Clinical Firewall

Before calling `research_verify_experiment` or handing off a Research Bundle into `/apps` or `OpenArtifact`, verify all 6 deterministic gates:

1. **Data Nature Gate (`observed` vs `simulated`)**: Observed-research experiments must reference only `observed` Zone 2 assets; simulated/synthetic cohorts must be explicitly declared and labeled as teaching/exploratory benchmarks.
2. **Schema & Leakage Gate**: No target-leakage columns, no `Case Truth` / `scenario_hidden_fact` references, and explicit missingness disclosure (never silently zero-fill missing labs).
3. **Sample Size & Feasibility Gate**: Cohort meets minimum subgroup counts and inclusion/exclusion criteria match the registered `StudyProtocol`.
4. **Statistical Sanity Gate**: Rates and attainment metrics use true numerator/denominator ratios (`SUM(num) / NULLIF(SUM(den), 0)`), never average-of-averages; effect sizes report sample size `N` and uncertainty intervals.
5. **Reproducibility & Lineage Gate**: Exact dataset `assetId@version` or model snapshot, script checksum, and execution environment metadata are frozen inside the bundle manifest.
6. **Clinical Knowledge Firewall (`exploratory-research-only`)**: Every evidence record, bundle summary, wiki page, and handed-off app draft carries the `exploratory-research-only` marker and never modifies installed Disease Packs, clinical order templates, or formal patient charts.
