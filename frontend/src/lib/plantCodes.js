// Presentation only. The server checks the selected ID and plant membership.
export const isNationalCode = code => ['NILS', 'NILS002'].includes(String(code).toUpperCase());
export const isWorkspaceCode = code => isNationalCode(code) || ['NEMR', 'NEMR001'].includes(String(code).toUpperCase());
