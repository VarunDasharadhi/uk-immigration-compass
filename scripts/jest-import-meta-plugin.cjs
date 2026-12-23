module.exports = function importMetaPlugin() {
  return {
    visitor: {
      MetaProperty(p) {
        p.replaceWithSourceString("({ url: require('url').pathToFileURL(__filename).href })");
      },
    },
  };
};
