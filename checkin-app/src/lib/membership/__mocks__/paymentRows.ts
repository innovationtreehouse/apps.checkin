/** The payment and plan-request row writers, inert: unit suites test the application's columns; the integration suite tests the rows. */
export const livePersonId = jest.fn().mockResolvedValue(null);
export const lockOpenPlanRequests = jest.fn().mockResolvedValue(undefined);
export const lockPaymentRows = jest.fn().mockResolvedValue(undefined);
export const paymentRowForOrder = jest.fn().mockResolvedValue(null);
export const recordPayingRow = jest.fn().mockResolvedValue(undefined);
export const recordNonPayingRow = jest.fn().mockResolvedValue(true);
export const refundPayingRow = jest.fn().mockResolvedValue(true);
export const markPayingRowRefundOwed = jest.fn().mockResolvedValue(undefined);
export const openPlanRequest = jest.fn().mockResolvedValue(undefined);
export const changePlanRequestKind = jest.fn().mockResolvedValue(undefined);
export const closePlanRequest = jest.fn().mockResolvedValue(null);
