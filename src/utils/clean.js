function clean(val) {
  return typeof val === "string" ? val.trim() : "";
}

module.exports = { clean };
