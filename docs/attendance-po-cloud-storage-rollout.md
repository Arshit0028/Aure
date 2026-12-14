# Attendance, PO workspace and Cloudinary storage rollout

## Scope
- HR's registered attendance and the OnTime biometric feed remain separate; the management dashboard shows both (biometric totals are scoped to active OnTime employees with HR read permission). Unprocessed OnTime counts show an em dash, not an asserted zero. No attendance status or employee record is altered.
- Daily biometric register exposes essential columns first, with OnTime technical fields available on demand. PO receipt/closure and matching panels use full width with locally scrolling tables.
- New ordinary file attachments use Cloudinary; an explicit local fallback is available only in development or test. Cloudinary rejects never trigger a disk fallback. New business documents, product library media and company/plant branding assets use authenticated raw Cloudinary originals, with byte length and SHA-256 verified by readback before metadata is written. Existing permission-checked download routes remain in place. Ordinary attachments retain their existing delivery policy. New private cloud links are generated server-side, not returned to users.
- Existing database and disk records are not automatically migrated or deleted. Spreadsheet imports that are parsed rather than retained and bundled static assets are not stored as user documents.

## Configuration and deployment
Set the complete CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET in the **backend** runtime, or use CLOUDINARY_URL alone. A partial explicit set is rejected, even with a URL present. Never put secrets into Vercel frontend variables. ALLOW_LOCAL_FILES=false on Render. Restart/redeploy backend. Confirm that the provider account permits authenticated raw assets and the largest allowed upload size.

## Historical records
The main branch contains 11 tracked files under .local-uploads as of this investigation. They are not evidence of a current upload falling back to disk. Run `cd backend && npm run check:local-files` on the original host with the correct database and file directory. Back up both the database and source files first; audit references including embedded local URLs, and identify missing files. Migrate only verified originals using the proper delivery policy, compare SHA-256 and byte count, then atomically update references. Do not delete the local originals or remove Git-tracked files until all references, downloads, PDFs and access checks pass. Historical GridFS and MongoDB blobs still use their existing read paths. A production data migration is not included.

## Required staging verification before merge
- Upload one representative file through each category (BOM/design/QC/vendor bill/general, private business document, public and private product media, and company/plant brand asset); verify Cloudinary bytes and ERP download/preview/PDF/client ZIP.
- Missing and incorrect credentials must fail without creating local files. Test unauthenticated access to private raw URLs (denied), authorized ERP download including ranges, and cross-plant/role denial.
- Verify legacy disk/GridFS/database content remains readable. Check Cloudinary plan limits and PDF latency under normal and failed network conditions. Test upload failures and potential orphan assets; never delete a blob shared with another plant.
- At desktop and mobile widths verify PO long item names, scroll containment and all receipt/amendment controls, biometric expanded rows, filters and dashboard data provenance.
- Run existing CI and new mocked storage tests. Actual Render/Cloudinary credentials, production data and authenticated staging are not accessible in this review.
