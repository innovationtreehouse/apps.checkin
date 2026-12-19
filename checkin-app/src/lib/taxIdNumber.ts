/** An Employer Identification Number as stored, `NN-NNNNNNN`, from nine digits with or without the dash; null when it is not one. */
export function normalizeTaxIdNumber(raw: string): string | null {
    const m = /^(\d{2})-?(\d{7})$/.exec(raw.trim());
    return m ? `${m[1]}-${m[2]}` : null;
}
