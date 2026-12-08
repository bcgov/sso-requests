import { inject, injectable } from 'tsyringe';
import { IntegrationService } from '@/services/integration-service';
import { AuthContext } from '@/modules/authorization';
import { ACTIONS, RESOURCES } from '@sso/authz';

@injectable()
export class IntegrationController {
  private attributes = ['id', 'projectName', 'authType', 'environments', 'status', 'createdAt', 'updatedAt', 'devIdps'];

  constructor(@inject('IntegrationService') private integrationService: IntegrationService) {}

  public async getIntegration(id: number, authz: AuthContext) {
    const int = await this.integrationService.getById(id, authz, {
      resource: RESOURCES.INTEGRATIONS,
      action: ACTIONS.READ,
    });
    return Object.fromEntries(
      Object.entries(int)
        .filter(([prop]) => this.attributes.includes(prop))
        .map(([prop, value]) => [prop === 'devIdps' ? 'identityProviders' : prop, value]),
    );
  }

  public async list(authz: AuthContext) {
    const ints = await this.integrationService.listAccessible(authz, this.attributes);
    return ints.map((int) =>
      Object.fromEntries(
        Object.entries(int)
          .filter(([prop]) => this.attributes.includes(prop))
          .map(([prop, value]) => [prop === 'devIdps' ? 'identityProviders' : prop, value]),
      ),
    );
  }
}
