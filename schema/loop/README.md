# Loop project store schema

`loop.v2.schema.json` describes `<project>/system/loop.json`, the Loop's stored definitions (loops, their stages and engine config).

- **Writer:** `encodeProjectStore` in `ui/screens/loop/native/model.ts` (`LOOP_SCHEMA_VERSION = 2`).
- **Readers:** `model.ts` (`decodeProjectStore`), and `desktop/workspace-core/src/loops/spec.rs`, which reads the loops' ids and names and their stages (`kind`, `enabled`, `command`) to approve and run shell stages.
- **Compatibility:** readers must tolerate unknown fields, since newer builds add fields, and a stage this build does not understand (an unknown or missing `kind`) is kept and written back verbatim, so `kind` is not required. A breaking change needs a new `loop.v3.schema.json` and a `LOOP_SCHEMA_VERSION` bump.
- **Drift guard:** `ui/screens/loop/tests/loop-json-schema.test.mjs` validates the fixtures and the encoder output against this schema, and checks that `$defs.KnownKind` equals `LOOP_STAGE_KINDS`. Change the schema and the code together.
