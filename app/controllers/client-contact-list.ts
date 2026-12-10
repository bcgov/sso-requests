import { getAdminClient } from '@app/keycloak/adminClient';
import { getAllActiveRequests } from '@app/queries/request';
import { getTeamEmails } from '@app/shared/templates/helpers';

const KEYCLOAK_ENVIRONMENTS = ['dev', 'test', 'prod'] as const;
const PAGE_SIZE = 100;
const REALM_ADMINISTRATOR_SUFFIX = 'Realm Administrator';

type KeycloakGroup = {
  id?: string;
  name?: string;
  subGroups?: KeycloakGroup[];
};

type AdminClient = Awaited<ReturnType<typeof getAdminClient>>['kcAdminClient'];

const normalizeEmails = (emails: Array<string | null | undefined>) => {
  const normalized = emails.map((email) => email?.trim().toLowerCase()).filter((email): email is string => !!email);
  return Array.from(new Set(normalized));
};

const flattenGroups = (groups: KeycloakGroup[]): KeycloakGroup[] =>
  groups.flatMap((group) => [group, ...flattenGroups(group.subGroups || [])]);

export const getStandardRealmContacts = async () => {
  const activeIntegrations = (await getAllActiveRequests('', { raw: true })) as Array<{ teamId?: number | null }>;
  const teamIds = Array.from(
    new Set(
      activeIntegrations
        .map((integration) => integration.teamId)
        .filter((teamId): teamId is number => typeof teamId === 'number'),
    ),
  );
  const teamEmails = await Promise.all(teamIds.map((teamId) => getTeamEmails(teamId)));

  return normalizeEmails(teamEmails.flat());
};

const getAllMatchingGroups = async (kcAdminClient: AdminClient): Promise<KeycloakGroup[]> => {
  const groups: KeycloakGroup[] = [];

  for (let first = 0; ; first += PAGE_SIZE) {
    const page = (await kcAdminClient.groups.find({
      realm: 'master',
      first,
      max: PAGE_SIZE,
      briefRepresentation: false,
      populateHierarchy: true,
    })) as KeycloakGroup[];

    groups.push(...page);
    if (page.length < PAGE_SIZE) break;
  }

  const uniqueGroups = new Map<string, KeycloakGroup>();
  for (const group of flattenGroups(groups)) {
    if (group.name?.endsWith(REALM_ADMINISTRATOR_SUFFIX)) {
      uniqueGroups.set(group.id || group.name, group);
    }
  }

  return Array.from(uniqueGroups.values());
};

const getGroupMemberEmails = async (kcAdminClient: AdminClient, groupId: string) => {
  const emails: Array<string | undefined> = [];

  for (let first = 0; ; first += PAGE_SIZE) {
    const members = await kcAdminClient.groups.listMembers({
      realm: 'master',
      id: groupId,
      first,
      max: PAGE_SIZE,
      briefRepresentation: false,
    });

    emails.push(...members.map((member) => member.email));
    if (members.length < PAGE_SIZE) break;
  }

  return emails;
};

export const getCustomRealmContacts = async () => {
  const contactsByEnvironment = await Promise.all(
    KEYCLOAK_ENVIRONMENTS.map(async (environment) => {
      const { kcAdminClient } = await getAdminClient({ serviceType: 'gold', environment });
      const groups = await getAllMatchingGroups(kcAdminClient);
      const contacts = await Promise.all(
        groups
          .filter((group): group is KeycloakGroup & { id: string } => !!group.id)
          .map((group) => getGroupMemberEmails(kcAdminClient, group.id)),
      );

      return contacts.flat();
    }),
  );

  return normalizeEmails(contactsByEnvironment.flat());
};

export const getClientContactList = async () => {
  const [standardRealmContacts, customRealmContacts] = await Promise.all([
    getStandardRealmContacts(),
    getCustomRealmContacts(),
  ]);

  return normalizeEmails([...standardRealmContacts, ...customRealmContacts]);
};
