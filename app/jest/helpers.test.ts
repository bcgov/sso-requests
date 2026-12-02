import { getRequestedEnvironments, canDeleteMember, getDifferences } from 'utils/helpers';
import { isValidKeycloakURIDev, isValidKeycloakURIProd } from 'utils/validate';

describe('kecloak URIs', () => {
  it('should validate the URI correctly', () => {
    expect(isValidKeycloakURIDev('*')).toBe(true);
    expect(isValidKeycloakURIDev('*:')).toBe(false);
    expect(isValidKeycloakURIDev(':/')).toBe(false);
    expect(isValidKeycloakURIDev('//')).toBe(false);
    expect(isValidKeycloakURIDev('example://*')).toBe(true);

    // Keycloak 26.6.4: wildcards in hostnames are no longer valid
    expect(isValidKeycloakURIDev('https://example.com*')).toBe(false);
    expect(isValidKeycloakURIDev('https://*.example.com')).toBe(false);
    expect(isValidKeycloakURIDev('https://exam*ple.com')).toBe(false);
    // full hostname wildcard (scheme://*) is still accepted
    expect(isValidKeycloakURIDev('https://*')).toBe(true);
    // wildcard in path is still accepted
    expect(isValidKeycloakURIDev('https://example.com/*')).toBe(true);
    expect(isValidKeycloakURIDev('https://example.com/path*')).toBe(true);

    expect(isValidKeycloakURIProd('*')).toBe(false);

    expect(isValidKeycloakURIProd('http://a')).toBe(true);
    expect(isValidKeycloakURIProd('https://a')).toBe(true);
    expect(isValidKeycloakURIProd('custom://a')).toBe(true);
    expect(isValidKeycloakURIProd('custom://')).toBe(false);
    expect(isValidKeycloakURIProd('https://')).toBe(false);
    expect(isValidKeycloakURIProd('http://')).toBe(false);
    expect(isValidKeycloakURIProd('http:/')).toBe(false);
    expect(isValidKeycloakURIProd(' http:/')).toBe(false);
    expect(isValidKeycloakURIProd('http://a ')).toBe(false);
    expect(isValidKeycloakURIProd('http://a b')).toBe(false);
    expect(isValidKeycloakURIProd('http://a#b')).toBe(false);
    expect(isValidKeycloakURIProd('http://ab#')).toBe(false);

    expect(isValidKeycloakURIProd('a://b')).toBe(true);
    expect(isValidKeycloakURIProd('://b')).toBe(false);
    expect(isValidKeycloakURIProd('//b')).toBe(false);

    expect(isValidKeycloakURIProd('a-b://c')).toBe(true);
    expect(isValidKeycloakURIProd('ab-://c')).toBe(true);
    expect(isValidKeycloakURIProd('a-b-://c')).toBe(true);
    expect(isValidKeycloakURIProd('-ab://c')).toBe(false);

    expect(isValidKeycloakURIProd('a.b://c')).toBe(true);
    expect(isValidKeycloakURIProd('ab.://c')).toBe(true);
    expect(isValidKeycloakURIProd('a.b.://c')).toBe(true);
    expect(isValidKeycloakURIProd('.ab://c')).toBe(false);

    expect(isValidKeycloakURIProd('https://example.com/apple')).toBe(true);
    expect(isValidKeycloakURIProd('https://example.com/*')).toBe(true);
    expect(isValidKeycloakURIProd('https://example*')).toBe(false);
    expect(isValidKeycloakURIProd('https://example.com*')).toBe(false);
    expect(isValidKeycloakURIProd('https://exam***ple.com*')).toBe(false);
  });
});

describe('Get Requested Environments', () => {
  it('returns the expected environments for idir', () => {
    expect(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['dev'],
      }).map((v) => v.name),
    ).toEqual(['dev']);
    expect(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['test'],
      }).map((v) => v.name),
    ).toEqual(['test']);
    expect(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['dev', 'test'],
      }).map((v) => v.name),
    ).toEqual(['dev', 'test']);
    expect(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['dev', 'test', 'prod'],
      }).map((v) => v.name),
    ).toEqual(['dev', 'test', 'prod']);
  });
  it('returns the expected environments for bceid', () => {
    expect(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['dev'],
      }).map((v) => v.name),
    ).toEqual(['dev']);
    expect(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['test'],
      }).map((v) => v.name),
    ).toEqual(['test']);
    expect(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['dev', 'test'],
      }).map((v) => v.name),
    ).toEqual(['dev', 'test']);
    console.log(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['dev', 'test', 'prod'],
        bceidApproved: false,
      }),
    );
    expect(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['dev', 'test', 'prod'],
        bceidApproved: false,
      }).map((v) => v.name),
    ).toEqual(['dev', 'test', 'prod']);
    console.log(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['dev', 'test', 'prod'],
        bceidApproved: true,
      }),
    );
    expect(
      getRequestedEnvironments({
        realm: 'standard',
        environments: ['dev', 'test', 'prod'],
        bceidApproved: true,
      }).map((v) => v.name),
    ).toEqual(['dev', 'test', 'prod']);
  });
});
describe('Can Delete Member', () => {
  it('Should return false if the user is the last admin', () => {
    expect(
      canDeleteMember(
        [
          {
            role: 'admin',
            id: 1,
            idirEmail: '',
            pending: false,
          },
          {
            role: 'member',
            id: 2,
            idirEmail: '',
            pending: false,
          },
        ],
        1,
      ),
    ).toBe(false);
  });
  it('Should return true if the user is not an admin', () => {
    expect(
      canDeleteMember(
        [
          {
            role: 'admin',
            id: 1,
            idirEmail: '',
          },
          {
            role: 'member',
            id: 2,
            idirEmail: '',
          },
        ],
        2,
      ),
    ).toBe(true);
  });

  it('Should return false when the only other admin is pending', () => {
    expect(
      canDeleteMember(
        [
          {
            role: 'admin',
            id: 1,
            idirEmail: '',
            pending: false,
          },
          {
            role: 'admin',
            id: 2,
            idirEmail: '',
            pending: true,
          },
        ],
        1,
      ),
    ).toBe(false);
  });
});

describe('Get Differences', () => {
  it('ignores changes between empty values', () => {
    const original: any = { devHomePageUri: null, testHomePageUri: null, devLoginTitle: '' };
    const updated: any = { devHomePageUri: '', testHomePageUri: undefined, devLoginTitle: null };
    expect(getDifferences(updated, original)).toBeUndefined();
  });

  it('keeps real changes alongside empty ones', () => {
    const original: any = { devHomePageUri: null, prodHomePageUri: null, devValidRedirectUris: ['https://a'] };
    const updated: any = { devHomePageUri: '', prodHomePageUri: 'https://b', devValidRedirectUris: ['https://a', '*'] };
    const changes = getDifferences(updated, original);
    expect(new Set(changes?.map((change) => change.path?.[0]))).toEqual(
      new Set(['prodHomePageUri', 'devValidRedirectUris']),
    );
  });

  it('uses readable division and BC Government Unit values in the diff', () => {
    const original: any = { divisionId: 10, bcgovUnitId: 20 };
    const updated: any = { divisionId: 11, bcgovUnitId: 21 };

    expect(
      getDifferences(updated, original, {
        divisionId: {
          fieldName: 'division',
          values: { '10': 'Technology Division', '11': 'Security Division' },
        },
        bcgovUnitId: {
          fieldName: 'bcgovUnit',
          values: { '20': 'Citizens Services', '21': 'Finance' },
        },
      }),
    ).toEqual([
      {
        kind: 'E',
        path: ['division'],
        lhs: 'Technology Division',
        rhs: 'Security Division',
      },
      {
        kind: 'E',
        path: ['bcgovUnit'],
        lhs: 'Citizens Services',
        rhs: 'Finance',
      },
    ]);
  });
});
