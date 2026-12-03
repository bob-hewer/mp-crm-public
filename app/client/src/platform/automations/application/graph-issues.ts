import { translateUi } from '@core/i18n/ui-text';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { availableSources, type WorkflowGraph } from './graph';
import { bindingAnalysis, workflowBinding } from './workflow-expression';
export function graphIssues(graph: WorkflowGraph): string[] {
  const issues: string[] = [];
  const start = graph.nodes.find((n) => n.kind === 'trigger');
  const visit = new Set<string>(),
    active = new Set<string>();
  function walk(id: string) {
    if (active.has(id)) {
      issues.push(translateUi('automationsTheWorkflowContainsACycleUseA'));
      return;
    }
    if (visit.has(id)) return;
    visit.add(id);
    active.add(id);
    for (const edge of graph.edges.filter((e) => e.source === id)) walk(edge.target);
    active.delete(id);
  }
  if (start) walk(start.id);
  else issues.push(translateUi('automationsATriggerIsRequired'));
  for (const node of graph.nodes) {
    const label = node.label || node.id;
    if (!visit.has(node.id))
      issues.push(translateUi('automationsValue1ThisStepIsNotConnectedTo', label));
    const sources = new Set(availableSources(graph, node.id).map((n) => n.id));
    function check(value: unknown) {
      if (!value || typeof value !== 'object') return;
      const binding = workflowBinding(value);
      if (binding) {
        try {
          if (
            bindingAnalysis(binding).dependencies.some(
              (path) => path.startsWith('steps.') && !sources.has(path.split('.')[1] ?? ''),
            )
          )
            issues.push(
              translateUi('automationsValue1TheSelectedPrecedingStepIsUnavailable', label),
            );
        } catch (error) {
          issues.push(`${label}: ${publicErrorDescription(error)}`);
        }
        return;
      }
      for (const child of Object.values(value)) check(child);
    }
    check(node.config);
    if (
      ['create', 'read', 'update', 'delete', 'restore', 'relate', 'unrelate'].includes(node.kind) &&
      !node.config['objectKey']
    )
      issues.push(translateUi('automationsValue1SelectAnObject', label));
    if (node.kind === 'foreach' && !node.config['items'])
      issues.push(translateUi('automationsValue1SelectAListToIterate', label));
    if (node.body) issues.push(...graphIssues(node.body).map((issue) => `${label} / ${issue}`));
  }
  return [...new Set(issues)];
}
