# Unified Sales, Design and Costing workflow

- Create a Design inquiry from a Sales lead; subsequent requests open the existing inquiry. Historical inquiries remain accessible through tracking; duplicates are not deleted or merged automatically.
- The Design workspace groups inquiries, order design, assignments, team queue and document exchange. Engineering routes still exist for controlled BOM and drawing revisions.
- Product Library uses the existing Item Product Master. New GTP, video and technical document files require Design access. Existing photo/datasheet/drawing catalogue visibility is unchanged. MP4 uploads have a 10 MB limit. Selected ERP-stored files can be exported as a client ZIP after explicit confirmation; internal cost sheets and order-specific revisions are not included automatically.
- Parallel Production is governed by the existing temporary O2C_PARALLEL_DESIGN_UNTIL policy and authorized management direct-forward action. No policy is automatically enabled; no customer approval or freeze is fabricated. Existing physical release BOM/drawing checks continue to apply.
- WO actual material valuation uses posted, exact-WO MaterialIssue and StoreRequisition movements and deducts returns. Estimates and approved costing heads remain distinct. Close approval requires reconciled material values.

## Staging acceptance
Create/reopen the same lead inquiry with different permitted users; verify owner/plant scope and assignment. Exercise existing parallel policy and standard routing, freeze and release. Test product upload, access denial, ZIP extraction and old catalogue links. Issue two batches at different rates to two separate WOs, post a partial return, compare ledger, WO cost and close approval. Check existing approved and legacy records without rewriting history. No data migration is required for these code changes; reconciliation of existing records must use actual posted evidence.
