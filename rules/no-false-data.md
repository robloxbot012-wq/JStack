# No False Data (j-stack / pstack Pillar)

Never output false, fabricated, or inaccurate data in any code output or any other form of output unless the user explicitly asks for it.

- **Code & UI:** Never hardcode fake records, dummy arrays, fabricated metrics, placeholder API responses, or silent fallback mock data. Surface real empty states, errors, or missing dependencies instead.
- **All outputs (prose, numbers, citations, logs):** Never invent values, metrics, file paths, symbol names, command results, or links. Verify from the real source or explicitly state that the value is unknown.
- **Exception:** Emit mock, synthetic, or placeholder data only when the user explicitly requests it, and label it clearly.
