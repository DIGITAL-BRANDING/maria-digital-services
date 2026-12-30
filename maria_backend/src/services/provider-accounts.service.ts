import { env } from '../config/env.js';

export type KtechProviderAccount = 'nimc_aggregator_api' | 'ktech_verifications';

export const KTECH_ACCOUNT_SERVICES: Record<KtechProviderAccount, { label: string; description: string; services: string[]; envKeys: string[] }> = {
  nimc_aggregator_api: {
    label: 'NIMC AGREGATOR API',
    description: 'NIN slip verification, IPE Clearance, NIN Personalization, and NIN Validation',
    services: [
      'NIN_SLIP_PREMIUM', 'NIN_SLIP_STANDARD', 'NIN_SLIP_REGULAR', 'NIN_SLIP_VNIN', 'NIN_SLIP_INFORMATION',
      'NIN_PHONE_SLIP_PREMIUM', 'NIN_PHONE_SLIP_STANDARD', 'NIN_PHONE_SLIP_REGULAR', 'NIN_PHONE_SLIP_VNIN',
      'NIN_PHONE_SLIP_INFORMATION', 'NIN_DEMOGRAPHIC', 'IPE_CLEARANCE',
      'NIN_VALIDATION_GENERAL', 'NIN_VALIDATION_NO_RECORD', 'NIN_VALIDATION_SIM', 'NIN_VALIDATION_BANK',
      'NIN_VALIDATION_UPDATE_RECORDS', 'NIN_VALIDATION_MODIFICATION', 'NIN_VALIDATION_PHOTO_ERROR', 'NIN_VALIDATION_VNIN',
      'NIN_PERSONALIZATION'
    ],
    envKeys: ['NIMC_AGGREGATOR_NIN_API_KEY', 'NIMC_AGGREGATOR_PERSONALIZATION_API_KEY', 'NIMC_AGGREGATOR_IPE_API_KEY', 'NIMC_AGGREGATOR_VALIDATION_API_KEY']
  },
  ktech_verifications: {
    label: 'K-TECH VERIFICATIONS',
    description: 'NIN fallback, Personalization, BVN, JAMB, TIN, CAC, airtime, and data services',
    services: [
      'BVN_SLIP_PREMIUM', 'BVN_SLIP_STANDARD', 'BVN_RETRIEVAL',
      'JAMB_CBT_PRACTICE', 'JAMB_ORIGINAL_RESULT', 'JAMB_ADMISSION_LETTER', 'JAMB_EXAM_SLIP',
      'JAMB_RESULT_SLIP', 'JAMB_ADMISSION_STATUS', 'JAMB_REPRINT_REGISTRATION_SLIP',
      'JAMB_REPRINT_CHANGE_OF_COURSE_SLIP', 'JAMB_REPRINT_ORIGINAL_RESULT_SLIP', 'JAMB_CAPS_SCORE_SCREENSHOT',
      'JAMB_RETRIEVE_EMAIL', 'JAMB_OLEVEL_UPLOAD_CHECK', 'JAMB_REPRINT_INDEMNITY_FORM', 'JAMB_TRANSFER_APPROVAL_CHECK',
      'TIN_INDIVIDUAL', 'TIN_CORPORATE', 'CAC_SOLE', 'CAC_PARTNERSHIP', 'CAC_LLC',
      'AIRTIME_PURCHASE', 'DATA_PURCHASE'
    ],
    envKeys: [
      'KTECH_VERIFICATIONS_NIN_API_KEY', 'KTECH_VERIFICATIONS_PERSONALIZATION_API_KEY',
      'KTECH_VERIFICATIONS_BVN_API_KEY', 'KTECH_VERIFICATIONS_ASYNC_API_KEY', 'KTECH_VERIFICATIONS_VTU_API_KEY'
    ]
  }
};

const LEGACY_ENV_KEYS: Record<string, string[]> = {
  NIMC_AGGREGATOR_NIN_API_KEY: ['KTECH_NIN_API_KEY'],
  NIMC_AGGREGATOR_IPE_API_KEY: ['KTECH_IPE_API_KEY'],
  NIMC_AGGREGATOR_VALIDATION_API_KEY: ['KTECH_VALIDATION_API_KEY'],
  KTECH_VERIFICATIONS_PERSONALIZATION_API_KEY: ['KTECH_PERSONALIZATION_API_KEY'],
  KTECH_VERIFICATIONS_BVN_API_KEY: ['KTECH_BVN_API_KEY'],
  KTECH_VERIFICATIONS_ASYNC_API_KEY: ['KTECH_ASYNC_API_KEY'],
  KTECH_VERIFICATIONS_VTU_API_KEY: ['KTECH_VTU_API_KEY']
};

function isConfigured(key: string) {
  const candidates = [key, ...(LEGACY_ENV_KEYS[key] ?? [])];
  return candidates.some((candidate) => Boolean(env[candidate as keyof typeof env]));
}

export function ktechAccountForService(service: string): KtechProviderAccount {
  return KTECH_ACCOUNT_SERVICES.nimc_aggregator_api.services.includes(service)
    ? 'nimc_aggregator_api'
    : 'ktech_verifications';
}

export function ktechProviderAccountStatus() {
  return Object.entries(KTECH_ACCOUNT_SERVICES).map(([id, account]) => {
    const configuredKeys = account.envKeys.filter(isConfigured);
    return {
      id: id as KtechProviderAccount,
      ...account,
      configuredKeys,
      missingKeys: account.envKeys.filter((key) => !configuredKeys.includes(key)),
      configured: configuredKeys.length === account.envKeys.length
    };
  });
}
