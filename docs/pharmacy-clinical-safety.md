# Pharmacy clinical safety checks

## Patient clinical history protection

The Pharmacy Till stores patient allergy and current-medicine lists as AES-256-GCM encrypted JSON. Configure `PHARMACY_PHI_ENCRYPTION_KEY` as a 32-byte key encoded as 64 hexadecimal characters or base64 before pharmacists use the clinical-history screens. Keep the key in the deployment secret store and back it up separately from the database. The same key is required to read existing encrypted history; changing it without re-encrypting stored records makes that history unavailable.

## Interaction rules

Interaction rules are tenant-specific and pharmacist-managed. Each rule requires two active ingredients, a severity, a warning, a pharmacist action, and a clinical source reference. The application checks a patient's active recorded medicines against the current prescription and these rules. It also flags repeated active ingredients and unreviewed allergy or medication histories.

No comprehensive interaction database is bundled. Tenants must maintain sourced rules using references they are authorized to use and appropriate to their practice. A missing alert does not establish that a medicine combination is safe. Review the linked source and patient context before acting.

## Dispensing workflow

The server calculates the safety check during pharmacist review and stores its hash with the acknowledgement. Checkout recalculates it and stops dispensing if patient history or active interaction rules have changed since review. A pharmacist must then review and acknowledge the updated prompts.

Prescription instructions are printed verbatim as entered. The selected English, French, or Kinyarwanda language translates the label headings and fixed guidance; it does not translate clinical dosage instructions.
