const { handleNumberLookup } = require('./_proxy');

module.exports = async (req, res) => {
  await handleNumberLookup(req, res);
};
