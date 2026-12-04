# Roadmap (project on hold)

Done: stats engine, Docker sandbox, job queue, GitHub App, auto-bisect, evaluation harness (docker-eval-v1), read-only API and dashboard.

Remaining:
- README rewrite with architecture diagram, measured results and screenshots (docs/img/)
- docs/architecture.md, SECURITY.md, CHANGELOG.md
- npm run demo:seed (real data for the dashboard)
- bisect exit codes: separate inconclusive from error
- transient-failure handling in the webhook path (worker-side git/network, retries)
- evaluation chart axis labels (x-axis collisions, y-axis ticks)
- real-Docker bisect demo run and bisect accuracy evaluation
- GitHub About text, topics, pin the repository
