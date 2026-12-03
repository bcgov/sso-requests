import { DataTypes } from 'sequelize';

export const name = '2026.08.07T10.00.00.add-p2p-enabled';

export const up = async ({ context: sequelize }) => {
  await sequelize.getQueryInterface().addColumn('requests', 'p2p_enabled', {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  });
};

export const down = async ({ context: sequelize }) => {
  await sequelize.getQueryInterface().removeColumn('requests', 'p2p_enabled');
};

export default { name, up, down };
