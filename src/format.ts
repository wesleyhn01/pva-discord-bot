export const money = (amount: number) => `$${amount.toFixed(2)}`;

/** Drops +1, because most websites ask for the number without it. */
export const phoneNumber = (number: string) => number.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '$1 $2 $3');
