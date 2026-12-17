# National Enterprises branding and mail isolation

Plant code NILS002 is the sole trigger for the National brand. The supplied 801 × 187 PNG is preserved as the print header; the globe/leaf symbol is cropped from it for the navigation rail and document watermark. The NEMR assets and existing templates remain unchanged. Legal name, GSTIN, address, bank accounts, signature and stamp still come from the document's own verified plant profile. National cannot initialize by copying the global profile or fall back to global letterhead when no National profile exists. Check any previously initialized National legal profile manually before issuing statutory documents; this release does not change or certify stored legal or tax data.

The project reports retain the full Excel registers; a separate branded internal PDF summary and branded material issue slip are available. The PDF summary is not an invoice.

## Mail

* The existing configured Google OAuth domain list also allows nationalgroupinc.com. Google authentication is still disabled when existing OAuth configuration is absent; exact verified existing user, Workspace claim, administrator verification, role and plant permissions remain mandatory. Google Cloud consent must permit the second Workspace organization (existing internal-only consent may require reconfiguration). No new credentials or auto-created employees are required.
* Selected National requests use a distinct mail_settings key national-NILS002. No global BCC or name is inherited. National archive BCC is limited to the approved domain. Sending National documents requires the authenticated user's verified National Gmail. New National logs have explicit plant ownership, and history uses selected plant visibility. Old untagged mail remains legacy history; no migration or deletion.
* Automatic National external email remains disabled. BG expiry continues as in-app reminders. Enable unattended alerts only in a separately authorized integration with a connected dedicated National mailbox. NEMR's automatic mail policy is not changed.

## Release checks

Run the existing release workflow including production-only OCR, security audit, authenticated Chromium and isolated replica-set integration. Verify both plants separately. The Google fixture uses signed synthetic tokens; actual Google sign-in requires approved Google Cloud consent and a real verified National work account. Do not send live test email or write live masters to prove deployment.