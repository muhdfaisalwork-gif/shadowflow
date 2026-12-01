import { product, feature, plan } from '@kelviq/cli/config';

export const shadowflowProduct = product({
  identifier: 'shadowflow',
  name: 'ShadowFlow',
  taxCode: 'saas',
  description: 'Visual AI workflow automation platform',
});

export const unlimitedWorkflows = feature({
  identifier: 'shadowflow-unlimited-workflows',
  name: 'Unlimited Workflows',
  type: 'BOOLEAN',
});

export const aiCopilot = feature({
  identifier: 'shadowflow-ai-copilot',
  name: 'Unlimited AI Copilot',
  type: 'BOOLEAN',
});

export const teamVault = feature({
  identifier: 'shadowflow-team-vault',
  name: 'Team Credential Vault & RBAC',
  type: 'BOOLEAN',
});

export const dedicatedSla = feature({
  identifier: 'shadowflow-dedicated-sla',
  name: 'Dedicated SLA & Onboarding',
  type: 'BOOLEAN',
});

export const shadowflowPro = plan({
  identifier: 'shadowflow-pro',
  name: 'Shadow Flow Pro',
  product: 'shadowflow',
  description: 'For creators, startups & power automators scaling production flows',
  isVisible: true,
  entitlements: [
    { feature: 'shadowflow-unlimited-workflows', value: true },
    { feature: 'shadowflow-ai-copilot', value: true },
  ],
  prices: [
    {
      priceType: 'PAID',
      currency: 'USD',
      freeTrial: false,
      trialPeriod: 0,
      enabled: true,
      taxBehavior: 'EXCLUSIVE',
      chargeCatalogPrice: [
        {
          feature: null,
          priceModel: 'FLAT',
          paymentType: 'ADVANCE_COMMITMENT',
          reset: 'NEVER',
          charges: [
            { chargePeriod: 'MONTHLY', priceData: { amount: 19 } },
            { chargePeriod: 'YEARLY', priceData: { amount: 180 } },
          ],
        },
      ],
    },
  ],
});

export const shadowflowEnterprise = plan({
  identifier: 'shadowflow-enterprise',
  name: 'Shadow Flow Team & Agency',
  product: 'shadowflow',
  description: 'For agencies & enterprises delivering client automations at scale',
  isVisible: true,
  entitlements: [
    { feature: 'shadowflow-unlimited-workflows', value: true },
    { feature: 'shadowflow-ai-copilot', value: true },
    { feature: 'shadowflow-team-vault', value: true },
    { feature: 'shadowflow-dedicated-sla', value: true },
  ],
  prices: [
    {
      priceType: 'PAID',
      currency: 'USD',
      freeTrial: false,
      trialPeriod: 0,
      enabled: true,
      taxBehavior: 'EXCLUSIVE',
      chargeCatalogPrice: [
        {
          feature: null,
          priceModel: 'FLAT',
          paymentType: 'ADVANCE_COMMITMENT',
          reset: 'NEVER',
          charges: [
            { chargePeriod: 'MONTHLY', priceData: { amount: 49 } },
            { chargePeriod: 'YEARLY', priceData: { amount: 468 } },
          ],
        },
      ],
    },
  ],
});
