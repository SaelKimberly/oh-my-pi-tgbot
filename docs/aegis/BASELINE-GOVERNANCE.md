# Baseline Governance

Baseline snapshots live under `baseline/` and record the inspected stack, owners, contracts, and verification commands at a point in time.

Rules:
- Read the latest baseline before planning or making cross-module changes.
- Update a baseline when owners, commands, runtime boundaries, or compatibility contracts change.
- Cite the baseline path in plans that depend on it.
- Baseline records are evidence of inspection, not proof that tests pass or that a plan is approved.
