# Biometric presentation and private storage follow-up

- Biometric navigation, routes, daily/monthly attendance, reports and dashboard remain enabled. Employment status labels, departure column and Working/Left filter are hidden on the biometric people screen. Actual attendance outcomes remain visible.
- OnTime's 1900-01-01 placeholder is not a departure date. Explicit inactive/deleted flags and real departure dates still matter internally. Historical saved months and source records are untouched. Dashboard signals delayed heartbeats. Repairing the Windows bridge itself requires access to the HR PC; no sync credentials or source data were changed.
- Run the private storage migration in a maintenance window, from backend with the intended database. First take a restorable database backup and run:
  ```bash
  npm run check:cloudinary-live -- --run
  npm run migrate:private-cloudinary
  npm run check:local-files
  ```
  The probe creates only a synthetic object, verifies bytes and denial of unsigned access, and requests cleanup. The migration dry run reads and verifies real original bytes without writes. Only after reviewing the dry-run report, confirming a backup, and ensuring no concurrent uploads, run:
  ```bash
  npm run migrate:private-cloudinary -- --apply --backup-confirmed
  ```
  The script verifies each original, copies it to authenticated Cloudinary storage, checks the copy, and updates storage metadata without changing document identities. It retains all original bytes for rollback. Never delete them without a separately verified retention plan. Review failures and retry; inspect Cloudinary for orphans after interrupted writes. The 10 historical local attachment records require their real originals, which did not match tracked repository paths; this script does not move or delete those files.
- Re-run the backend runtime advisory check with `npm run audit:runtime`. This is a blocking audit when high/critical advisories remain. The prior audit identified Mongoose/MongoDB driver, Nodemailer, ExcelJS dependency tree and XLSX; the frontend also had development-tool advisories. No unverified major dependency version or lockfile change is made in this PR. Resolve in a dedicated dependency-upgrade change with npm registry access, regenerate lockfiles, and rerun the whole integration suite, imports/exports, mail, PDF and production-equivalent transactions. Do not use audit fix --force on production.
- Verify the UI on desktop and mobile and test authenticated ERP file upload/download, PDF rendering and cross-plant denial after deploy. The cloud probe does not test those application workflows.
