const init = (sequelize: any, DataTypes: any) => {
  const P2pRequest = sequelize.define(
    'P2pRequest',
    {
      id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
      },
      request_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: {
          model: 'requests',
          key: 'id',
        },
        onUpdate: 'CASCADE',
        onDelete: 'CASCADE',
      },
      submission_id: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      requester: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      access_request: {
        type: DataTypes.JSONB,
        allowNull: false,
      },
    },
    {
      tableName: 'p2p_requests',
      underscored: true,
    },
  );

  return P2pRequest;
};

export default init;
