export const SSO_EMAIL_ADDRESS = 'bcgov.sso@gov.bc.ca';

export const KEYCLOAK_VULNERABILITY_EMAIL_ADDRESSES = [
  'george.dallas@gov.bc.ca',
  'jonathan.sharman@gov.bc.ca',
  'jonathan.langlois@gov.bc.ca',
  'nithinshekar.kuruba@gov.bc.ca',
  'bcgov.sso@gov.bc.ca',
  'marco.villeneuve@gov.bc.ca',
  'tian.zhang@gov.bc.ca',
];

export const IDIM_EMAIL_ADDRESS =
  process.env.NEXT_PUBLIC_APP_ENV === 'production' ? 'idim.consulting@gov.bc.ca' : 'bcgov.sso@gov.bc.ca';

export const OCIO_EMAIL_ADDRESS = 'bcgov.sso@gov.bc.ca';

export const SOCIAL_APPROVAL_EMAIL_ADDRESS = 'bcgov.sso@gov.bc.ca';

export const DIT_EMAIL_ADDRESS = 'ditrust@gov.bc.ca';

export const DIT_ADDITIONAL_EMAIL_ADDRESS =
  process.env.NEXT_PUBLIC_APP_ENV === 'production' ? 'aaron.unger@gov.bc.ca' : 'bcgov.sso@gov.bc.ca';

export const OTP_EMAIL_ADDRESS_CC =
  process.env.NEXT_PUBLIC_APP_ENV === 'production'
    ? ['ditrust@gov.bc.ca', 'dt.support@gov.bc.ca']
    : ['bcgov.sso@gov.bc.ca'];
export const OTP_EMAIL_ADDRESS_BCC =
  process.env.NEXT_PUBLIC_APP_ENV === 'production' ? ['olena.mitovska@gov.bc.ca'] : ['bcgov.sso@gov.bc.ca'];

export const WAM_EMAIL_ADDRESS =
  process.env.NEXT_PUBLIC_APP_ENV === 'production' ? 'wam@gov.bc.ca' : 'bcgov.sso@gov.bc.ca';
