export const BONUS_POINTS_STEP_USD = 2000; // Minimum & step order: every $2,000 earns 100 points
export const BONUS_POINTS_PER_STEP = 100; // +100 points per $2,000 multiple ($2k-$3,999 -> 100, $4k-$5,999 -> 200)
export const POINT_USD_VALUE = 0.5; // 1 point = $0.50 discount on next modification order

export interface LoyaltyTransaction {
  id: string;
  orderId: string;
  type: 'earn' | 'redeem' | 'refund';
  points: number;
  totalPayable?: number;
  mechanicId?: string;
  note: string;
  at: string;
}

export interface DiscountCalculation {
  subtotal: number;
  maxRedeemable: number;
  discountPoints: number;
  discountUsd: number;
  totalPayable: number;
  bonusPoints: number;
}

/**
 * Computes loyalty bonus points:
 * - Below $2,000 -> 0 points
 * - Every $2,000 multiple -> +100 points ($2,000-$3,999.99 -> 100, $4,000-$5,999.99 -> 200, etc.)
 */
export function calculateBonusPoints(totalPayable: number): number {
  if (!Number.isFinite(totalPayable) || totalPayable < BONUS_POINTS_STEP_USD) return 0;
  return Math.floor(totalPayable / BONUS_POINTS_STEP_USD) * BONUS_POINTS_PER_STEP;
}

/**
 * Computes net payable total and bonus points after clamping requested discount points.
 */
export function calculateDiscountedOrder(params: {
  subtotal: number;
  availablePoints: number;
  requestedPoints: number;
}): DiscountCalculation {
  const safeSubtotal =
    Number.isFinite(params.subtotal) && params.subtotal > 0
      ? Math.round(params.subtotal * 100) / 100
      : 0;
  const safeAvailable =
    Number.isFinite(params.availablePoints) && params.availablePoints > 0
      ? Math.floor(params.availablePoints)
      : 0;
  const safeRequested =
    Number.isFinite(params.requestedPoints) && params.requestedPoints > 0
      ? Math.floor(params.requestedPoints)
      : 0;

  const maxRedeemable = Math.min(safeAvailable, Math.floor(safeSubtotal / POINT_USD_VALUE));
  const discountPoints = Math.min(safeRequested, maxRedeemable);
  const discountUsd = discountPoints * POINT_USD_VALUE;
  const totalPayable = Math.max(0, Math.round((safeSubtotal - discountUsd) * 100) / 100);
  const bonusPoints = calculateBonusPoints(totalPayable);

  return {
    subtotal: safeSubtotal,
    maxRedeemable,
    discountPoints,
    discountUsd,
    totalPayable,
    bonusPoints,
  };
}
