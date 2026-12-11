function releaseConnection(connection) {
  if (connection) connection.release();
}

module.exports = { releaseConnection };
