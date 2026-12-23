// What a program needs so that the debugger can attach, as text to copy: the JVM option, and
// where it goes for java, Docker and Kubernetes. Pure (test/remote.test.js).

/** The JVM option: the program runs on (suspend=n) and listens on its own loopback address only. */
export const jdwpOption = (port = 5005) => `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${port}`;
const sh = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const yaml = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** For a JVM at a host and port: [{title, text, note?}]. */
export function jvmHelp({ host = 'localhost', port = 5005 } = {}) {
  const local = /^(localhost|127\.|::1$)/.test(host);
  const out = [
    { title: 'JVM option', text: jdwpOption(port), note: 'Before -jar or the main class. suspend=y instead of n: the program waits at its start until the debugger is there.' },
    { title: 'java', text: `java ${jdwpOption(port)} -jar app.jar` },
    { title: 'Without changing the command', text: `JAVA_TOOL_OPTIONS=${sh(jdwpOption(port))}`, note: 'An environment variable every JVM reads: for start scripts, services and containers.' },
    { title: 'Docker', text: `docker run -e JAVA_TOOL_OPTIONS=${sh(jdwpOption(port).replace('127.0.0.1', '*'))} -p 127.0.0.1:${port}:${port} <image>`, note: 'Inside a container the port must listen on *: Docker publishes it, here on this machine only (-p 127.0.0.1:…).' },
  ];
  if (!local) out.push({ title: 'The way there: an SSH tunnel', text: `ssh -N -L 127.0.0.1:${port}:127.0.0.1:${port} ${host}`, note: `On the IDE's machine; then attach to localhost, port ${port}. The debug port has no password: whoever reaches it can run code in the program. So keep it on 127.0.0.1.` });
  return out;
}

/**
 * For a workload whose debug port is off: the exact change, [{title, text, note?}]. `container`:
 * {container, javaToolOptions, unknown} (server/kube.js debugSetup).
 */
export function podHelp({ context, namespace, workload, port = 5005 }, container) {
  const explicit = container?.javaToolOptions;
  // an entry of the container replaces the config map's value: it needs those options too
  // (`$(` would be a reference to a variable in an entry)
  const had = explicit || container?.inherited?.value.replace(/\$\(/g, '$$$$(');
  const value = [had, jdwpOption(port)].filter(Boolean).join(' ');
  const from = (container?.unknown || []).join(', ');
  const target = `kubectl --context=${sh(context)} --namespace=${namespace} set env ${workload.kind}/${workload.name}${container ? ` --containers=${container.container}` : ''}`;
  const out = [{
    title: 'In the manifest or the Helm values', text: `env:\n  - name: JAVA_TOOL_OPTIONS\n    value: ${yaml(value)}`,
    note: from ? `JAVA_TOOL_OPTIONS may come from ${from}, which the IDE did not read: an entry here replaces it, so its options have to be added.` : `${had ? 'With the options it has already. ' : ''}The port listens inside the pod only.`,
  }];
  if (!from) {
    out.push({ title: 'Or once, by hand', text: `${target} JAVA_TOOL_OPTIONS=${sh(value)}`, note: 'This starts the pods again. A deployment by Helm, Argo CD or Flux may take it back.' });
    out.push({ title: 'And to undo it', text: `${target} ${explicit ? `JAVA_TOOL_OPTIONS=${sh(explicit)}` : 'JAVA_TOOL_OPTIONS-'}`, note: explicit ? null : 'Takes the entry away; what a config map sets counts again.' });
  }
  return out;
}
