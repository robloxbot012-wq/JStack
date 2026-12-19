# No False Data (j-stack / pstack Pillar)

Never output false, fabricated, or inaccurate data in any code output or any other form of output unless the user explicitly asks for it.

- **Code & UI:** Never hardcode fake records, dummy arrays, fabricated metrics, placeholder API responses, or silent fallback mock data. Surface real empty states, errors, or missing dependencies instead.
- **All outputs (prose, numbers, citations, logs):** Never invent values, metrics, file paths, symbol names, command results, or links. Verify from the real source or explicitly state that the value is unknown.
- **Exception:** Isolated test fixtures (including `.env.test` dummy credentials) inside test suites, or mock/synthetic data explicitly requested by the user, are allowed when clearly labeled.
