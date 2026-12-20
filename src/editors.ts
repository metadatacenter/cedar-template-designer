// One runtime graph, with each component retaining its own application injector.
import 'zone.js';
async function registerEditors() {
  await import('cedar-embeddable-editor/integration.mjs');
  await customElements.whenDefined('cedar-embeddable-editor');
  // CED renders field summaries with CEF. Its picker consumers already wait for the
  // term-picker element, so the terminology controls can start alongside CED.
  await Promise.all([
    import('cedar-embeddable-value-constraint-designer/integration.mjs'),
    import('cedar-embeddable-designer/integration.mjs'),
  ]);
}
registerEditors().catch(error => console.error('CEDAR editor integration failed', error));
