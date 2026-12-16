export const ONBOARDING_STORAGE_KEY = 'studioOnboardingSeen'
export const ONBOARDING_STEP_COUNT = 3

export function shouldShowOnboarding(
  smoke: boolean,
  storage: Pick<Storage, 'getItem'> = localStorage,
): boolean {
  return !smoke && storage.getItem(ONBOARDING_STORAGE_KEY) !== '1'
}

export function markOnboardingSeen(storage: Pick<Storage, 'setItem'> = localStorage): void {
  storage.setItem(ONBOARDING_STORAGE_KEY, '1')
}

export function clampOnboardingStep(step: number): number {
  if (!Number.isFinite(step)) return 0
  return Math.min(ONBOARDING_STEP_COUNT - 1, Math.max(0, Math.trunc(step)))
}
