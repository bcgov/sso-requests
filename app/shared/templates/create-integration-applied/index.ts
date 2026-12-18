import Handlebars from 'handlebars';
import { getEmailTemplate, processRequest } from '../helpers';
import { IntegrationData } from '@app/shared/interfaces';
import { sendEmail } from '@app/utils/ches';
import {
  DIT_EMAIL_ADDRESS,
  IDIM_EMAIL_ADDRESS,
  DIT_ADDITIONAL_EMAIL_ADDRESS,
  SOCIAL_APPROVAL_EMAIL_ADDRESS,
  OTP_EMAIL_ADDRESS_CC,
  OTP_EMAIL_ADDRESS_BCC,
  WAM_EMAIL_ADDRESS,
} from '@app/shared/local';
import { getIntegrationEmails } from '../helpers';
import { EMAILS } from '@app/shared/enums';
import type { RenderResult } from '../index';
import {
  usesBcServicesCard,
  usesBcServicesCardProd,
  usesBceid,
  usesBcgovIdir,
  usesDigitalCredentialProd,
  usesOTPProd,
  usesSocial,
} from '@app/helpers/integration';

const SUBJECT_TEMPLATE = `SSO integration request ready`;
const template = getEmailTemplate('create-integration-applied/create-integration-applied.html');

const subjectHandler = Handlebars.compile(SUBJECT_TEMPLATE, { noEscape: true });
const bodyHandler = Handlebars.compile(template, { noEscape: true });

interface DataProps {
  integration: IntegrationData;
  hasBceid?: boolean;
  waitingGithubProdApproval?: boolean;
  waitingBcServicesCardProdApproval?: boolean;
  waitingSocialProdApproval?: boolean;
  waitingOTPProdApproval?: boolean;
  entraGuestAccountsEnabled?: boolean;
  usesBcServicesCardIdp?: boolean;
  usesBcgovIdirIdp?: boolean;
  entraApplications?: string;
}

export const render = async (originalData: DataProps): Promise<RenderResult> => {
  const { integration } = originalData;
  const data = {
    ...originalData,
    integration: await processRequest(integration),
    entraGuestAccountsEnabled: usesBcgovIdir(integration) && integration.entraGuestAccountsEnabled,
    usesBcServicesCardIdp: usesBcServicesCard(integration),
    usesBcgovIdirIdp: usesBcgovIdir(integration),
  };

  return {
    subject: subjectHandler(data),
    body: bodyHandler(data),
  };
};

export const send = async (data: DataProps, rendered: RenderResult) => {
  const { integration } = data;
  const emails = await getIntegrationEmails(integration);
  let cc: string[] = [];
  let bcc: string[] = [];
  if (usesBceid(integration) || usesBcServicesCardProd(integration)) cc.push(IDIM_EMAIL_ADDRESS);
  if (usesOTPProd(integration)) {
    cc = cc.concat(OTP_EMAIL_ADDRESS_CC);
    bcc = bcc.concat(OTP_EMAIL_ADDRESS_BCC);
  }
  if (usesSocial(integration)) cc.push(SOCIAL_APPROVAL_EMAIL_ADDRESS);
  if (usesDigitalCredentialProd(integration)) {
    cc.push(DIT_EMAIL_ADDRESS, DIT_ADDITIONAL_EMAIL_ADDRESS);
  }
  if (usesBcgovIdir(integration)) cc.push(WAM_EMAIL_ADDRESS);

  return sendEmail({
    code: EMAILS.CREATE_INTEGRATION_APPLIED,
    to: emails,
    cc,
    bcc,
    ...rendered,
  });
};

export default { render, send };
