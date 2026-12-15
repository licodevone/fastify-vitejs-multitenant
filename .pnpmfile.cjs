module.exports = {
  hooks: {
    readPackage(pkg) {
      // O gerador OpenAPI usa a API JavaScript do TypeScript 5.
      if (pkg.name === "openapi-typescript" && pkg.peerDependencies?.typescript === "^5.x") {
        pkg.dependencies = { ...pkg.dependencies, typescript: "5.9.3" };
        delete pkg.peerDependencies.typescript;
      }
      return pkg;
    },
  },
};
