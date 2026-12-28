// The IDE's debugger: attaches to a JVM started with -agentlib:jdwp=…,server=y and drives it with
// JDI (the JDK's debugging API, module jdk.jdi). It talks to the IDE's server (server/debug.js)
// with one JSON object per line: requests on stdin ({id, cmd, ...}), answers ({id, ok, ...} or
// {id, error}) and events ({event, ...}) on stdout. Runs from source, no build:
//   java IdeDebugger.java
//
// Breakpoints are given by source file (its package and file name), not by class: they also hit
// in Groovy (closures, Spock features are classes of their own, compiled from the same file).
// While the program is stopped every thread is (suspend policy "all"): the IDE shows the stack
// and the variables of the thread that stopped; continuing or stepping resumes them all.
//
// A program that runs elsewhere (attach with suspend: "thread") stops only the thread that hit a
// breakpoint: a server keeps answering its health checks and everyone else. Threads that hit one
// while another is shown wait, suspended, and are shown one after the other.

import com.sun.jdi.*;
import com.sun.jdi.connect.*;
import com.sun.jdi.event.*;
import com.sun.jdi.request.*;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;

public class IdeDebugger {
    static final PrintStream OUT;
    static {
        OUT = new PrintStream(new FileOutputStream(FileDescriptor.out), true, StandardCharsets.UTF_8);
        System.setOut(System.err); // nothing else on the protocol's stream
    }
    /** Stepping does not stop in these (the JDK, Groovy's runtime: call sites, metaclasses). */
    static final String[] STEP_EXCLUDES = { "java.*", "javax.*", "jdk.*", "sun.*", "com.sun.*", "org.codehaus.groovy.*", "groovy.lang.*", "groovy.runtime.*", "org.apache.groovy.*" };

    VirtualMachine vm;
    final Map<String, FileBps> bps = new ConcurrentHashMap<>(); // file -> its breakpoints
    volatile ThreadReference stopped; // the thread the program stopped in (null: running)
    final Map<Integer, Object> refs = new HashMap<>(); // variables' children, while stopped
    int nextRef = 1; // never starts again: an id from before a step names nothing afterwards
    boolean threadOnly; // stop only the thread that hit the breakpoint
    boolean remote; // not started by the IDE: maybe running already
    volatile boolean heldAtStart; // it waited for us (suspend=y)
    final Deque<ThreadReference> waiting = new ArrayDeque<>(); // stopped at a breakpoint while another is shown
    final Timer timer = new Timer("waiting", true);

    int policy() { return threadOnly ? EventRequest.SUSPEND_EVENT_THREAD : EventRequest.SUSPEND_ALL; }

    static class FileBps {
        String file, pkg, sourceName;
        List<Bp> list = new ArrayList<>();
        ClassPrepareRequest prepare;
    }
    static class Bp {
        int line;
        boolean verified;
        List<BreakpointRequest> requests = new ArrayList<>();
    }
    /** A frame's variables (ref of its scope). */
    record FrameRef(ThreadReference thread, int index) {}

    public static void main(String[] args) throws Exception {
        new IdeDebugger().loop();
    }

    void loop() throws IOException {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            if (line.isBlank()) continue;
            Object id = null;
            try {
                @SuppressWarnings("unchecked") Map<String, Object> req = (Map<String, Object>) Json.parse(line);
                id = req.get("id");
                Map<String, Object> res = handle(req);
                if (res == null) res = new LinkedHashMap<>();
                res.put("id", id);
                res.put("ok", true);
                send(res);
            } catch (Throwable e) {
                Map<String, Object> res = new LinkedHashMap<>();
                res.put("id", id);
                res.put("error", e.getClass().getSimpleName() + (e.getMessage() != null ? ": " + e.getMessage() : ""));
                send(res);
            }
        }
        if (vm != null) try { vm.dispose(); } catch (Exception ignored) { }
    }

    static synchronized void send(Map<String, Object> m) {
        OUT.println(Json.write(m));
    }
    static void event(String name, Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("event", name);
        for (int i = 0; i + 1 < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        send(m);
    }

    // ------------------------------------------------------------------ requests
    Map<String, Object> handle(Map<String, Object> r) throws Exception {
        String cmd = str(r, "cmd");
        switch (cmd) {
            case "attach":
                threadOnly = "thread".equals(str(r, "suspend"));
                remote = Boolean.TRUE.equals(r.get("remote"));
                return attach(str(r, "host"), num(r, "port"), num(r, "timeout"));
            case "setBreakpoints": return setBreakpoints(r);
            case "resume": if (!remote) resume(); else if (heldAtStart) { vm.resume(); event("continued"); } return null;
            case "continue": choose(r); resume(); return null;
            case "next": step(StepRequest.STEP_OVER, r); return null;
            case "stepIn": step(StepRequest.STEP_INTO, r); return null;
            case "stepOut": step(StepRequest.STEP_OUT, r); return null;
            case "pause": pause(); return null;
            case "threads": return threads();
            case "stack": return stack(r);
            case "scopes": return scopes(r);
            case "variables": return variables(r);
            case "evaluate": return evaluate(r);
            case "setValue": return setValue(r);
            case "text": return text(r);
            case "disconnect": disconnect(Boolean.TRUE.equals(r.get("terminate"))); return null;
            default: throw new IllegalArgumentException("unknown command " + cmd);
        }
    }

    Map<String, Object> attach(String host, int port, int timeout) throws Exception {
        AttachingConnector c = Bootstrap.virtualMachineManager().attachingConnectors().stream()
            .filter(x -> x.name().equals("com.sun.jdi.SocketAttach")).findFirst().orElseThrow();
        Map<String, Connector.Argument> a = c.defaultArguments();
        a.get("hostname").setValue(host == null ? "127.0.0.1" : host);
        a.get("port").setValue(String.valueOf(port));
        long until = System.currentTimeMillis() + Math.max(1000, timeout);
        IOException last = null;
        while (System.currentTimeMillis() < until) {
            try { vm = remote ? within(until - System.currentTimeMillis(), () -> c.attach(a)) : c.attach(a); break; } catch (IOException e) { last = e; Thread.sleep(200); }
        }
        if (vm == null) throw last != null ? last : new IOException("no JVM to attach to");
        Thread t = new Thread(this::events, "events");
        t.setDaemon(true);
        t.start();
        return map("vm", vm.name() + " " + vm.version());
    }

    /**
     * Attaches within a time: something else may listen there, or a forward to nothing, and the
     * connector waits for the handshake without an end (its timeout is for connecting only).
     */
    static VirtualMachine within(long ms, java.util.concurrent.Callable<VirtualMachine> attach) throws Exception {
        var job = new java.util.concurrent.FutureTask<>(attach);
        Thread t = new Thread(job, "attach");
        t.setDaemon(true);
        t.start();
        try { return job.get(Math.max(500, ms), java.util.concurrent.TimeUnit.MILLISECONDS); }
        catch (java.util.concurrent.TimeoutException e) { throw new IOException("something listens there, but it does not answer as a JVM's debug port"); }
        catch (java.util.concurrent.ExecutionException e) { if (e.getCause() instanceof Exception x) throw x; throw e; }
    }

    /** All breakpoints of a file, replacing its earlier ones. Answers which lines are verified. */
    Map<String, Object> setBreakpoints(Map<String, Object> r) {
        String file = str(r, "file");
        FileBps old = bps.remove(file);
        EventRequestManager erm = vm == null ? null : vm.eventRequestManager();
        if (old != null && erm != null) {
            for (Bp b : old.list) for (BreakpointRequest q : b.requests) safe(() -> erm.deleteEventRequest(q));
            if (old.prepare != null) safe(() -> erm.deleteEventRequest(old.prepare));
        }
        FileBps f = new FileBps();
        f.file = file;
        f.pkg = str(r, "pkg") == null ? "" : str(r, "pkg");
        f.sourceName = str(r, "sourceName");
        for (Object o : (List<?>) r.get("lines")) { Bp b = new Bp(); b.line = ((Number) o).intValue(); f.list.add(b); }
        if (!f.list.isEmpty()) bps.put(file, f);
        if (erm != null && !f.list.isEmpty()) {
            for (ReferenceType t : vm.allClasses()) if (matches(f, t)) place(f, t);
            ClassPrepareRequest p = erm.createClassPrepareRequest();
            p.addClassFilter(f.pkg.isEmpty() ? "*" : f.pkg + ".*");
            if (vm.canUseSourceNameFilters()) p.addSourceNameFilter(f.sourceName);
            p.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
            p.enable();
            f.prepare = p;
        }
        return map("verified", verified(f));
    }
    static List<Object> verified(FileBps f) {
        List<Object> v = new ArrayList<>();
        for (Bp b : f.list) if (b.verified) v.add(b.line);
        return v;
    }
    static boolean matches(FileBps f, ReferenceType t) {
        String n = t.name();
        int dot = n.lastIndexOf('.');
        String pkg = dot < 0 ? "" : n.substring(0, dot);
        if (!pkg.equals(f.pkg)) return false;
        try { return f.sourceName.equals(t.sourceName()); } catch (AbsentInformationException e) { return false; }
    }
    /** The breakpoints of a file in one of its classes (just loaded, or loaded already). */
    void place(FileBps f, ReferenceType t) {
        boolean changed = false;
        for (Bp b : f.list) {
            List<Location> locs;
            try { locs = t.locationsOfLine(b.line); } catch (AbsentInformationException | ClassNotPreparedException e) { continue; }
            for (Location l : locs) {
                if (b.requests.stream().anyMatch(q -> q.location().equals(l))) continue;
                BreakpointRequest q = vm.eventRequestManager().createBreakpointRequest(l);
                q.setSuspendPolicy(policy());
                q.enable();
                b.requests.add(q);
                if (!b.verified) { b.verified = true; changed = true; }
            }
        }
        if (changed) event("breakpoints", "file", f.file, "verified", verified(f));
    }

    void resume() {
        if (threadOnly) {
            ThreadReference t = stopped;
            if (t == null) return;
            clearStopped();
            event("continued");
            t.resume();
            showWaiting();
            return;
        }
        clearStopped();
        vm.resume();
        event("continued");
    }
    /** The page looks at a thread that waits: it goes on, and the one shown before waits instead. */
    synchronized void choose(Map<String, Object> r) {
        if (!threadOnly || !(r.get("threadId") instanceof Number id)) return;
        for (ThreadReference t : waiting) if (t.uniqueID() == id.longValue()) {
            waiting.remove(t);
            if (stopped != null) waiting.addFirst(stopped);
            stopped = t;
            return;
        }
    }
    /** The next thread that stopped at a breakpoint while another was shown. */
    void showWaiting() {
        ThreadReference t;
        synchronized (this) { if (stopped != null || (t = waiting.poll()) == null) return; stopped = t; }
        stopped(t, "breakpoint");
    }
    /** A thread stopped by itself (threadOnly): shown, or it waits while another one is. */
    void hit(ThreadReference t, String reason) {
        synchronized (this) {
            if (threadOnly && stopped != null && !stopped.equals(t)) { waiting.add(t); return; }
            stopped = t;
        }
        stopped(t, reason);
    }
    void step(int depth, Map<String, Object> r) {
        choose(r);
        ThreadReference t = thread(r);
        EventRequestManager erm = vm.eventRequestManager();
        for (StepRequest s : new ArrayList<>(erm.stepRequests())) if (s.thread().equals(t)) erm.deleteEventRequest(s);
        StepRequest s = erm.createStepRequest(t, StepRequest.STEP_LINE, depth);
        for (String x : STEP_EXCLUDES) s.addClassExclusionFilter(x);
        s.addCountFilter(1);
        s.setSuspendPolicy(policy());
        s.enable();
        clearStopped();
        if (threadOnly) {
            event("continued");
            t.resume();
            // a step may never end (the thread went back to its pool): the waiting ones show then
            timer.schedule(new TimerTask() { public void run() { safe(IdeDebugger.this::showWaiting); } }, 2000);
            return;
        }
        vm.resume();
        event("continued");
    }
    void pause() {
        if (threadOnly) throw new IllegalStateException("only threads at a breakpoint stop here: Pause would stop the whole program");
        vm.suspend();
        ThreadReference t = vm.allThreads().stream().filter(x -> x.name().equals("main")).findFirst()
            .orElse(vm.allThreads().stream().filter(x -> x.threadGroup() == null || !"system".equals(x.threadGroup().name())).findFirst().orElse(vm.allThreads().get(0)));
        stopped(t, "pause");
    }
    void disconnect(boolean terminate) {
        if (vm == null) return;
        try { if (terminate) vm.exit(1); else { vm.eventRequestManager().deleteAllBreakpoints(); vm.dispose(); } } catch (VMDisconnectedException ignored) { }
    }
    synchronized void clearStopped() { stopped = null; refs.clear(); }

    Map<String, Object> threads() {
        List<Object> out = new ArrayList<>();
        List<ThreadReference> all;
        // the others run on: only the stopped ones have a stack to show
        if (threadOnly) synchronized (this) { all = new ArrayList<>(waiting); if (stopped != null) all.add(0, stopped); }
        else all = vm.allThreads();
        for (ThreadReference t : all) {
            String group;
            try { group = t.threadGroup() == null ? "" : t.threadGroup().name(); } catch (Exception e) { group = ""; }
            out.add(map("id", t.uniqueID(), "name", t.name(), "group", group, "status", status(t), "current", t.equals(stopped)));
        }
        return map("threads", out);
    }
    static String status(ThreadReference t) {
        switch (t.status()) {
            case ThreadReference.THREAD_STATUS_RUNNING: return "running";
            case ThreadReference.THREAD_STATUS_SLEEPING: return "sleeping";
            case ThreadReference.THREAD_STATUS_MONITOR: return "monitor";
            case ThreadReference.THREAD_STATUS_WAIT: return "waiting";
            case ThreadReference.THREAD_STATUS_ZOMBIE: return "zombie";
            case ThreadReference.THREAD_STATUS_NOT_STARTED: return "not started";
            default: return "unknown";
        }
    }
    Map<String, Object> stack(Map<String, Object> r) throws IncompatibleThreadStateException {
        ThreadReference t = thread(r);
        List<Object> out = new ArrayList<>();
        int n = Math.min(t.frameCount(), 400);
        for (int i = 0; i < n; i++) out.add(frameInfo(t.frame(i), i));
        return map("frames", out, "total", t.frameCount());
    }
    static Map<String, Object> frameInfo(StackFrame f, int i) {
        Location l = f.location();
        Map<String, Object> m = location(l);
        m.put("index", i);
        m.put("method", l.method().name());
        return m;
    }
    static Map<String, Object> location(Location l) {
        Map<String, Object> m = new LinkedHashMap<>();
        String cls = l.declaringType().name();
        m.put("className", cls);
        int dot = cls.lastIndexOf('.');
        m.put("pkg", dot < 0 ? "" : cls.substring(0, dot));
        try { m.put("sourceName", l.sourceName()); } catch (AbsentInformationException e) { m.put("sourceName", null); }
        try { m.put("sourcePath", l.sourcePath()); } catch (AbsentInformationException e) { m.put("sourcePath", null); }
        m.put("line", l.lineNumber());
        m.put("method", l.method().name());
        return m;
    }

    /** A frame's variables: `this` and the visible locals (arguments when compiled without -g). */
    Map<String, Object> scopes(Map<String, Object> r) throws Exception {
        ThreadReference t = thread(r);
        int index = num(r, "frame");
        return map("ref", ref(new FrameRef(t, index)));
    }
    synchronized Map<String, Object> variables(Map<String, Object> r) throws Exception {
        Object holder = refs.get(num(r, "ref"));
        if (holder == null) throw new IllegalStateException("those variables are gone (the program went on)");
        List<Object> out = new ArrayList<>();
        if (holder instanceof FrameRef fr) {
            // every value first: showing one may call toString() on the thread, after which its
            // frames are no longer valid
            StackFrame f = fr.thread().frame(fr.index());
            Map<String, Slot> vals = new LinkedHashMap<>();
            ObjectReference self = f.thisObject();
            if (self != null) vals.put("this", new Slot(self, "", null));
            boolean noNames = false;
            try {
                List<LocalVariable> vs = f.visibleVariables();
                Map<LocalVariable, Value> got = f.getValues(vs);
                for (LocalVariable v : vs) vals.put(v.name(), local(fr.thread(), fr.index(), v, got.get(v)));
            } catch (AbsentInformationException e) {
                List<Value> args = f.getArgumentValues();
                for (int i = 0; i < args.size(); i++) vals.put("arg" + i, new Slot(args.get(i), "", null));
                noNames = true;
            }
            for (Map.Entry<String, Slot> e : vals.entrySet()) out.add(var(e.getKey(), e.getValue(), noNames && !e.getKey().equals("this") ? null : e.getKey()));
            if (noNames) out.add(map("name", "", "value", "(no variable names: compiled without debug information)", "type", ""));
        } else if (holder instanceof ArrayReference a) {
            int start = r.get("start") == null ? 0 : num(r, "start");
            int len = a.length();
            int end = Math.min(len, start + 1000);
            List<Value> vals = end > start ? a.getValues(start, end - start) : List.of();
            for (int i = 0; i < vals.size(); i++) out.add(var("[" + (start + i) + "]", element(a, start + i, vals.get(i)), "[" + (start + i) + "]"));
            if (end < len) out.add(map("name", "…", "value", (len - end) + " more", "type", ""));
        } else if (holder instanceof ObjectReference o) {
            List<Object> special = collection(o);
            if (special != null) out.addAll(special);
            ReferenceType t = o.referenceType();
            List<Field> fields = new ArrayList<>();
            for (Field fl : t.allFields()) if (!fl.isStatic()) fields.add(fl);
            if (special != null && !fields.isEmpty()) {
                // a collection: its elements first, its fields folded under one node
                out.add(map("name", "(fields)", "value", "", "type", "", "seg", "", "ref", ref(new Fields(o))));
            } else {
                Map<Field, Value> vals = o.getValues(fields);
                for (Field fl : fields) out.add(var(fl.name(), field(o, fl, vals.get(fl)), "." + fl.name()));
            }
        } else if (holder instanceof Fields fs) {
            ReferenceType t = fs.o().referenceType();
            List<Field> fields = new ArrayList<>();
            for (Field fl : t.allFields()) if (!fl.isStatic()) fields.add(fl);
            Map<Field, Value> vals = fs.o().getValues(fields);
            for (Field fl : fields) out.add(var(fl.name(), field(fs.o(), fl, vals.get(fl)), "." + fl.name()));
        }
        return map("variables", out);
    }
    record Fields(ObjectReference o) {}

    /** The elements of a collection or the entries of a map (by calling it), else null. */
    List<Object> collection(ObjectReference o) {
        ThreadReference t = stopped;
        if (t == null || !(o.referenceType() instanceof ClassType ct)) return null;
        try {
            if (isA(ct, "java.util.Map")) {
                Value set = call(o, "entrySet", t);
                Value arr = set instanceof ObjectReference s ? call(s, "toArray", t) : null;
                if (!(arr instanceof ArrayReference a)) return null;
                List<Object> out = new ArrayList<>();
                int n = Math.min(a.length(), 1000);
                for (int i = 0; i < n; i++) {
                    if (!(a.getValue(i) instanceof ObjectReference e)) continue;
                    Value k = call(e, "getKey", t), v = call(e, "getValue", t);
                    // a key that can be written in a watch: "text", 42, 'c', Status.OPEN
                    boolean plain = k instanceof StringReference ks ? ks.value().length() <= 200 : k instanceof ObjectReference ko && (boxed(ko) || isEnum(ko));
                    String key = display(k, false);
                    out.add(var(key, entry(e, v), plain ? "[" + key + "]" : null));
                }
                if (a.length() > n) out.add(map("name", "…", "value", (a.length() - n) + " more", "type", ""));
                return out;
            }
            if (isA(ct, "java.util.Collection")) {
                Value arr = call(o, "toArray", t);
                if (!(arr instanceof ArrayReference a)) return null;
                List<Object> out = new ArrayList<>();
                int n = Math.min(a.length(), 1000);
                for (int i = 0; i < n; i++) out.add(var("[" + i + "]", item(o, i, a.getValue(i)), "[" + i + "]"));
                if (a.length() > n) out.add(map("name", "…", "value", (a.length() - n) + " more", "type", ""));
                return out;
            }
        } catch (Exception e) { return null; }
        return null;
    }
    static boolean isA(ClassType ct, String iface) {
        for (InterfaceType i : ct.allInterfaces()) if (i.name().equals(iface)) return true;
        return false;
    }
    /** Calls a method without arguments on the stopped thread (only that thread runs meanwhile). */
    static Value call(ObjectReference o, String name, ThreadReference t) throws Exception {
        if (!(o.referenceType() instanceof ClassType ct)) return null;
        Method m = ct.concreteMethodByName(name, name.equals("toString") ? "()Ljava/lang/String;" : null);
        if (m == null) for (Method x : ct.allMethods()) if (x.name().equals(name) && x.argumentTypeNames().isEmpty() && !x.isAbstract()) { m = x; break; }
        if (m == null) return null;
        return o.invokeMethod(t, m, List.of(), ObjectReference.INVOKE_SINGLE_THREADED);
    }

    /**
     * A value and where it is kept: `type`, the declared type there ("" unknown); `set`, how to
     * put another one there (null: it cannot be, e.g. a final field).
     */
    record Slot(Value value, String type, Setter set) {}
    interface Setter { void set(Value v, ThreadReference t) throws Exception; }
    /** A place whose value the page may change: what it takes (`kind`, a type's name), an enum's class. */
    record Place(String kind, ReferenceType en, Setter set) {}

    static Slot local(ThreadReference t, int frame, LocalVariable v, Value value) {
        // its frame again when it is set: a method called meanwhile made this one stale
        return new Slot(value, v.typeName(), (x, on) -> t.frame(frame).setValue(v, x));
    }
    static Slot field(ObjectReference o, Field f, Value value) { return new Slot(value, f.typeName(), f.isFinal() ? null : f.isStatic() ? (x, on) -> ((ClassType) f.declaringType()).setValue(f, x) : (x, on) -> o.setValue(f, x)); }
    static Slot element(ArrayReference a, int i, Value value) { return new Slot(value, ((ArrayType) a.referenceType()).componentTypeName(), (x, on) -> a.setValue(i, x)); }
    /** A map's entry: through its setValue. */
    static Slot entry(ObjectReference e, Value value) { return new Slot(value, "", calls(e, "setValue", "(Ljava/lang/Object;)Ljava/lang/Object;", List.of())); }
    /** An element of a list (its set(i, value)); other collections cannot change one in place. */
    Slot item(ObjectReference o, int i, Value value) {
        boolean list = o.referenceType() instanceof ClassType ct && isA(ct, "java.util.List");
        return new Slot(value, "", list ? calls(o, "set", "(ILjava/lang/Object;)Ljava/lang/Object;", List.of(vm.mirrorOf(i))) : null);
    }
    static Setter calls(ObjectReference o, String method, String signature, List<Value> before) {
        Method m = o.referenceType() instanceof ClassType ct ? ct.concreteMethodByName(method, signature) : null;
        if (m == null) return null;
        return (x, t) -> {
            List<Value> args = new ArrayList<>(before);
            args.add(x);
            o.invokeMethod(t, m, args, ObjectReference.INVOKE_SINGLE_THREADED);
        };
    }

    /**
     * One row of the variables: `seg` is what an expression needs to get here from its parent
     * (".name", "[0]", "[\"key\"]"; a frame's variable: its name), absent when none does. A simple
     * value that can be changed has `place` (what setValue takes) and `edit`, its type.
     */
    Map<String, Object> var(String name, Slot slot, String seg) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("name", name);
        slot = unwrap(slot);
        Value v = slot.value();
        m.put("value", display(v, true));
        m.put("type", v == null ? "" : v.type().name());
        if (seg != null) m.put("seg", seg);
        if (v instanceof StringReference s && s.value().length() > SHOWN) m.put("long", ref(v)); // `text` has all of it
        if (v instanceof ArrayReference a ? a.length() > 0 : v instanceof ObjectReference o && !(v instanceof StringReference) && !boxed(o) && !isEnum(o))
            m.put("ref", ref(v));
        Place p = slot.set() == null ? null : place(slot);
        if (p != null) { m.put("place", ref(p)); m.put("edit", p.kind().replaceAll("^.*[.$]", "")); }
        return m;
    }
    /** Groovy keeps variables that closures change in a groovy.lang.Reference: what it holds. */
    static Slot unwrap(Slot slot) {
        if (!(slot.value() instanceof ObjectReference o) || !o.referenceType().name().equals("groovy.lang.Reference")) return slot;
        Field f = o.referenceType().fieldByName("value");
        return f == null ? slot : new Slot(o.getValue(f), "", (x, on) -> o.setValue(f, x));
    }
    static boolean isEnum(ObjectReference o) { return o.referenceType() instanceof ClassType ct && ct.isEnum(); }

    static final Set<String> PRIMITIVES = Set.of("boolean", "byte", "short", "char", "int", "long", "float", "double");
    /** What a simple value's place takes: by its declared type, else by the value there; null: not a simple one. */
    Place place(Slot s) {
        if (PRIMITIVES.contains(s.type())) return new Place(s.type(), null, s.set());
        if (s.value() instanceof StringReference) return new Place("java.lang.String", null, s.set());
        if (s.value() instanceof ObjectReference o) {
            if (boxed(o)) return new Place(o.referenceType().name(), null, s.set());
            return isEnum(o) ? new Place(o.referenceType().name(), o.referenceType(), s.set()) : null;
        }
        // null: only its declared type says what may go there
        if (s.type().equals("java.lang.String") || BOXED.contains(s.type())) return new Place(s.type(), null, s.set());
        if (s.type().isEmpty() || s.type().endsWith("]")) return null;
        for (ReferenceType t : vm.classesByName(s.type())) if (t instanceof ClassType ct && ct.isEnum()) return new Place(s.type(), t, s.set());
        return null;
    }

    /** Another value for a place: {place, value: as written in Java, a string also without its quotes}. */
    synchronized Map<String, Object> setValue(Map<String, Object> r) throws Exception {
        if (!(refs.get(num(r, "place")) instanceof Place p)) throw new IllegalStateException("that value is gone (the program went on)");
        ThreadReference t = thread(r);
        Value v = null;
        try {
            v = parse(p, String.valueOf(r.get("value")), t);
            p.set().set(v, t);
            return map("value", display(v, true));
        } catch (InvocationException e) {
            throw new IllegalArgumentException(thrown(e));
        } catch (InvalidTypeException | ClassNotLoadedException e) {
            throw new IllegalArgumentException("this value does not fit there: " + e.getMessage());
        } finally {
            if (v instanceof ObjectReference o) try { o.enableCollection(); } catch (Exception ignored) { }
        }
    }
    static String thrown(InvocationException e) {
        String n = e.exception().referenceType().name().replaceAll("^.*\\.", "");
        return n.equals("UnsupportedOperationException") ? "this collection cannot be changed (" + n + ")" : "the program threw " + n;
    }
    /** The value a text stands for. Objects are kept from the garbage collector until they are set. */
    Value parse(Place p, String text, ThreadReference t) throws Exception {
        String s = text.trim(), kind = p.kind();
        boolean primitive = PRIMITIVES.contains(kind);
        if (s.equals("null")) {
            if (primitive) throw new IllegalArgumentException(kind + " cannot be null");
            return null;
        }
        if (kind.equals("java.lang.String")) return kept(vm.mirrorOf(s.startsWith("\"") ? unquote(s, '"') : text));
        if (p.en() != null) {
            String n = s.substring(s.lastIndexOf('.') + 1);
            Field f = p.en().fieldByName(n);
            if (f == null || !f.isEnumConstant()) {
                List<String> all = new ArrayList<>();
                for (Field x : p.en().fields()) if (x.isEnumConstant()) all.add(x.name());
                throw new IllegalArgumentException("one of " + String.join(", ", all));
            }
            return p.en().getValue(f);
        }
        if (kind.startsWith("java.math.")) {
            try { if (kind.endsWith("BigDecimal")) new java.math.BigDecimal(s); else new java.math.BigInteger(s); } catch (NumberFormatException e) { throw new IllegalArgumentException("not a number: " + s); }
            ClassType ct = (ClassType) vm.classesByName(kind).get(0);
            return kept(ct.newInstance(t, ct.concreteMethodByName("<init>", "(Ljava/lang/String;)V"), List.of(kept(vm.mirrorOf(s))), ObjectReference.INVOKE_SINGLE_THREADED));
        }
        PrimitiveValue v = primitive(primitive ? kind : UNBOXED.get(kind), s);
        if (primitive) return v;
        ClassType ct = (ClassType) vm.classesByName(kind).get(0);
        for (Method m : ct.methodsByName("valueOf"))
            if (m.argumentTypeNames().equals(List.of(UNBOXED.get(kind)))) return kept((ObjectReference) ct.invokeMethod(t, m, List.of(v), ObjectReference.INVOKE_SINGLE_THREADED));
        throw new IllegalArgumentException("no " + kind + " can be made");
    }
    static ObjectReference kept(ObjectReference o) { o.disableCollection(); return o; }
    static final Map<String, String> UNBOXED = Map.of("java.lang.Integer", "int", "java.lang.Long", "long", "java.lang.Short", "short", "java.lang.Byte", "byte",
        "java.lang.Double", "double", "java.lang.Float", "float", "java.lang.Boolean", "boolean", "java.lang.Character", "char");
    PrimitiveValue primitive(String kind, String s) {
        if (kind.equals("boolean")) {
            if (!s.equals("true") && !s.equals("false")) throw new IllegalArgumentException("true or false");
            return vm.mirrorOf(s.equals("true"));
        }
        if (kind.equals("char")) {
            String c = s.length() > 1 && s.startsWith("'") ? unquote(s, '\'') : s;
            if (c.length() != 1) throw new IllegalArgumentException("one character, like 'a'");
            return vm.mirrorOf(c.charAt(0));
        }
        try {
            String n = s.replace("_", "");
            if (kind.equals("double")) return vm.mirrorOf(Double.parseDouble(n));
            if (kind.equals("float")) return vm.mirrorOf(Float.parseFloat(n));
            if (kind.equals("long")) return vm.mirrorOf((long) Long.decode(n.replaceFirst("[lL]$", "")));
            long l = Long.decode(n);
            long max = kind.equals("int") ? Integer.MAX_VALUE : kind.equals("short") ? Short.MAX_VALUE : Byte.MAX_VALUE;
            if (l > max || l < -max - 1) throw new IllegalArgumentException("too large for " + kind + ": " + s);
            return kind.equals("int") ? vm.mirrorOf((int) l) : kind.equals("short") ? vm.mirrorOf((short) l) : vm.mirrorOf((byte) l);
        } catch (NumberFormatException e) { throw new IllegalArgumentException("not a value for " + kind + ": " + s); }
    }
    /** The text of a Java literal in quotes. */
    static String unquote(String s, char q) {
        StringBuilder b = new StringBuilder();
        for (int i = 1; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == q) { if (i == s.length() - 1) return b.toString(); throw new IllegalArgumentException("a " + q + " inside the text needs a \\ before it"); }
            if (c != '\\') { b.append(c); continue; }
            if (++i >= s.length()) break;
            switch (c = s.charAt(i)) {
                case 'n' -> b.append('\n');
                case 'r' -> b.append('\r');
                case 't' -> b.append('\t');
                case 'b' -> b.append('\b');
                case 'f' -> b.append('\f');
                case '0' -> b.append('\0');
                case '\\', '"', '\'' -> b.append(c);
                case 'u' -> {
                    if (!s.substring(i + 1).matches("(?s)[0-9a-fA-F]{4}.*")) throw new IllegalArgumentException("four hex digits after \\u");
                    b.append((char) Integer.parseInt(s.substring(i + 1, i + 5), 16));
                    i += 4;
                }
                default -> throw new IllegalArgumentException("unknown escape \\" + c);
            }
        }
        throw new IllegalArgumentException("the closing " + q + " is missing");
    }
    /** All of a value's text, to copy: a long string whole, an object's toString(). */
    synchronized Map<String, Object> text(Map<String, Object> r) throws Exception {
        Object o = refs.get(num(r, "ref"));
        if (o == null) throw new IllegalStateException("that value is gone (the program went on)");
        if (o instanceof StringReference s) return map("text", s.value());
        if (o instanceof ObjectReference x && !(o instanceof ArrayReference)) {
            try { if (call(x, "toString", thread(r)) instanceof StringReference s) return map("text", s.value()); } catch (InvocationException e) { throw new IllegalStateException("toString(): " + thrown(e)); }
        }
        return map("text", o instanceof Value v ? display(v, false) : "");
    }

    synchronized int ref(Object o) { int r = nextRef++; refs.put(r, o); return r; }

    static final Set<String> BOXED = Set.of("java.lang.Integer", "java.lang.Long", "java.lang.Short", "java.lang.Byte", "java.lang.Double", "java.lang.Float", "java.lang.Boolean", "java.lang.Character",
        "java.math.BigDecimal", "java.math.BigInteger");
    static boolean boxed(ObjectReference o) { return BOXED.contains(o.referenceType().name()); }

    /** How a value reads: 42, "text", null, int[3], ArrayList size=2, Item@1234 "Item(name=a)". */
    String display(Value v, boolean withToString) {
        if (v == null) return "null";
        if (v instanceof StringReference s) return quote(s.value());
        if (v instanceof CharValue c) return "'" + c.value() + "'";
        if (v instanceof PrimitiveValue) return v.toString();
        if (v instanceof ArrayReference a) {
            String t = a.referenceType().name();
            return t.replaceFirst("\\[\\]$", "[" + a.length() + "]").replaceAll("^.*\\.", "");
        }
        ObjectReference o = (ObjectReference) v;
        ReferenceType rt = o.referenceType();
        String simple = rt.name().replaceAll("^.*\\.", "");
        ThreadReference t = stopped;
        try {
            if (boxed(o)) {
                Field f = rt.fieldByName("value");
                if (f != null && !(rt.name().startsWith("java.math"))) return display(o.getValue(f), false);
                if (t != null) { Value s = call(o, "toString", t); if (s instanceof StringReference sr) return sr.value(); }
            }
            if (rt instanceof ClassType ct && ct.isEnum()) {
                Field f = ct.fieldByName("name");
                Value n = f != null ? o.getValue(f) : null;
                return simple + "." + (n instanceof StringReference s ? s.value() : "?");
            }
            if (t != null && rt instanceof ClassType ct && (isA(ct, "java.util.Collection") || isA(ct, "java.util.Map"))) {
                Value n = call(o, "size", t);
                return simple + " size=" + (n == null ? "?" : n.toString());
            }
            if (withToString && t != null && rt instanceof ClassType ct) {
                Method m = ct.concreteMethodByName("toString", "()Ljava/lang/String;");
                if (m != null && !m.declaringType().name().equals("java.lang.Object")) {
                    Value s = o.invokeMethod(t, m, List.of(), ObjectReference.INVOKE_SINGLE_THREADED);
                    if (s instanceof StringReference sr) return simple + "@" + o.uniqueID() + " " + quote(sr.value());
                }
            }
        } catch (Exception ignored) { }
        return simple + "@" + o.uniqueID();
    }
    static final int SHOWN = 2000; // of a longer string this much shows
    static String quote(String s) {
        if (s.length() > SHOWN) s = s.substring(0, SHOWN) + "…";
        return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t") + "\"";
    }

    /**
     * A variable's value by name in a frame: `x`, `this`, a field of `this` or a static of the
     * frame's class, then `.field`, `.length` of an array, `[i]` of an array or a collection,
     * `["key"]` of a map (for hover and watches).
     */
    Map<String, Object> evaluate(Map<String, Object> r) throws Exception {
        ThreadReference t = thread(r);
        int frame = r.get("frame") == null ? 0 : num(r, "frame");
        String expr = str(r, "expr").trim();
        java.util.regex.Matcher m = EXPR.matcher(expr);
        int pos = 0;
        Slot cur = null;
        while (pos < expr.length()) {
            if (!m.find(pos) || m.start() != pos) throw new IllegalArgumentException("only names, .fields and [index] can be shown: " + expr);
            pos = m.end();
            String index = m.group(3), name = m.group(2);
            if (cur == null) {
                if (index != null || m.group(1) != null) throw new IllegalArgumentException("starts with a name: " + expr);
                cur = lookup(t, frame, name);
                continue;
            }
            Value v = unwrap(cur).value();
            if (v == null) throw new IllegalArgumentException("null");
            if (index != null) {
                try { cur = at(v, index, t); } catch (InvocationException e) { throw new IllegalArgumentException(thrown(e)); }
                continue;
            }
            if (m.group(1) == null) throw new IllegalArgumentException("expected . or [ in " + expr);
            if (v instanceof ArrayReference a && name.equals("length")) { cur = new Slot(vm.mirrorOf(a.length()), "int", null); continue; }
            if (!(v instanceof ObjectReference o)) throw new IllegalArgumentException("not an object");
            Field fl = o.referenceType().fieldByName(name);
            if (fl == null) throw new IllegalArgumentException(o.referenceType().name().replaceAll("^.*\\.", "") + " has no field " + name);
            cur = field(o, fl, o.getValue(fl));
        }
        if (cur == null) throw new IllegalArgumentException("nothing to show");
        return var(expr, cur, expr);
    }
    static final java.util.regex.Pattern EXPR = java.util.regex.Pattern.compile("\\s*(\\.\\s*)?([A-Za-z_$][\\w$]*)|\\s*\\[\\s*(\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*'|[\\w$.-]+)\\s*\\]");
    /** `[index]`: an array's or a collection's element, a map's value by its key as the variables show it. */
    Slot at(Value v, String index, ThreadReference t) throws Exception {
        ClassType ct = v instanceof ObjectReference o && o.referenceType() instanceof ClassType c ? c : null;
        if (ct != null && isA(ct, "java.util.Map")) {
            Value set = call((ObjectReference) v, "entrySet", t);
            if (set instanceof ObjectReference s && call(s, "toArray", t) instanceof ArrayReference a)
                for (Value x : a.getValues()) if (x instanceof ObjectReference e && display(call(e, "getKey", t), false).equals(index)) return entry(e, call(e, "getValue", t));
            throw new IllegalArgumentException("no key " + index);
        }
        if (!index.matches("\\d{1,9}")) throw new IllegalArgumentException("not a map: only [0], [1], …");
        int n = Integer.parseInt(index);
        if (v instanceof ArrayReference a) {
            if (n >= a.length()) throw new IllegalArgumentException("only " + a.length() + " elements");
            return element(a, n, a.getValue(n));
        }
        if (ct == null || !isA(ct, "java.util.Collection")) throw new IllegalArgumentException("not an array, a collection or a map");
        ObjectReference o = (ObjectReference) v;
        // a list: its get(n), called on the stopped thread
        Method get = isA(ct, "java.util.List") ? ct.concreteMethodByName("get", "(I)Ljava/lang/Object;") : null;
        if (get != null) return item(o, n, o.invokeMethod(t, get, List.of(vm.mirrorOf(n)), ObjectReference.INVOKE_SINGLE_THREADED));
        if (!(call(o, "toArray", t) instanceof ArrayReference a) || n >= a.length()) throw new IllegalArgumentException("no element " + n);
        return item(o, n, a.getValue(n));
    }
    Slot lookup(ThreadReference t, int frame, String name) throws Exception {
        StackFrame f = t.frame(frame);
        ObjectReference self = f.thisObject();
        if (name.equals("this")) return new Slot(self, "", null);
        try { LocalVariable v = f.visibleVariableByName(name); if (v != null) return local(t, frame, v, f.getValue(v)); } catch (AbsentInformationException ignored) { }
        if (self != null) { Field fl = self.referenceType().fieldByName(name); if (fl != null) return field(self, fl, self.getValue(fl)); }
        ReferenceType rt = f.location().declaringType();
        Field fl = rt.fieldByName(name);
        if (fl != null && fl.isStatic()) return new Slot(rt.getValue(fl), fl.typeName(), fl.isFinal() || !(rt instanceof ClassType ct) ? null : (x, on) -> ct.setValue(fl, x));
        throw new IllegalArgumentException("no variable " + name + " here");
    }

    ThreadReference thread(Map<String, Object> r) {
        Object id = r.get("threadId");
        if (id == null) { if (stopped == null) throw new IllegalStateException("the program is running"); return stopped; }
        long want = ((Number) id).longValue();
        synchronized (this) {
            if (stopped != null && stopped.uniqueID() == want) return stopped;
            for (ThreadReference t : waiting) if (t.uniqueID() == want) return t;
        }
        for (ThreadReference t : vm.allThreads()) if (t.uniqueID() == want) return t;
        throw new IllegalArgumentException("no thread " + want);
    }

    // ------------------------------------------------------------------ events
    void events() {
        EventQueue q = vm.eventQueue();
        try {
            while (true) {
                EventSet set = q.remove();
                boolean resume = true;
                for (Event e : set) {
                    if (e instanceof ClassPrepareEvent cp) {
                        for (FileBps f : bps.values()) if (matches(f, cp.referenceType())) place(f, cp.referenceType());
                    } else if (e instanceof BreakpointEvent b) {
                        deleteSteps(b.thread());
                        hit(b.thread(), "breakpoint");
                        resume = false;
                    } else if (e instanceof StepEvent s) {
                        StepRequest req = (StepRequest) s.request();
                        vm.eventRequestManager().deleteEventRequest(req);
                        if (synthetic(s.location())) {
                            // no line of anyone's code (a lambda's generated class, a bridge): go on the same way
                            StepRequest again = vm.eventRequestManager().createStepRequest(s.thread(), StepRequest.STEP_LINE, req.depth() == StepRequest.STEP_INTO ? StepRequest.STEP_INTO : StepRequest.STEP_OUT);
                            for (String x : STEP_EXCLUDES) again.addClassExclusionFilter(x);
                            again.addCountFilter(1);
                            again.setSuspendPolicy(policy());
                            again.enable();
                            continue;
                        }
                        hit(s.thread(), "step");
                        resume = false;
                    } else if (e instanceof VMStartEvent) {
                        heldAtStart = set.suspendPolicy() == EventRequest.SUSPEND_ALL;
                        resume = false; // started suspended (suspend=y): the IDE resumes it once breakpoints are set
                    } else if (e instanceof VMDeathEvent || e instanceof VMDisconnectEvent) {
                        event("terminated");
                        return;
                    }
                }
                if (resume) set.resume();
            }
        } catch (InterruptedException | VMDisconnectedException e) {
            event("terminated");
        }
    }
    static boolean synthetic(Location l) {
        return l.lineNumber() < 0 || l.declaringType().name().contains("$$Lambda") || l.method().isSynthetic() || l.method().isBridge();
    }
    void deleteSteps(ThreadReference t) {
        EventRequestManager erm = vm.eventRequestManager();
        for (StepRequest s : new ArrayList<>(erm.stepRequests())) if (s.thread().equals(t)) safe(() -> erm.deleteEventRequest(s));
    }
    void stopped(ThreadReference t, String reason) {
        synchronized (this) { refs.clear(); stopped = t; }
        Map<String, Object> loc = null;
        try { if (t.frameCount() > 0) loc = location(t.frame(0).location()); } catch (IncompatibleThreadStateException ignored) { }
        event("stopped", "reason", reason, "threadId", t.uniqueID(), "threadName", t.name(), "location", loc);
    }

    // ------------------------------------------------------------------ helpers
    static String str(Map<String, Object> r, String k) { Object v = r.get(k); return v == null ? null : v.toString(); }
    static int num(Map<String, Object> r, String k) { Object v = r.get(k); if (v == null) throw new IllegalArgumentException(k + " is missing"); return ((Number) v).intValue(); }
    static Map<String, Object> map(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        return m;
    }
    static void safe(Runnable r) { try { r.run(); } catch (Exception ignored) { } }

    /** Just enough JSON: objects, arrays, strings, numbers, true, false, null. */
    static final class Json {
        final String s; int i;
        Json(String s) { this.s = s; }
        static Object parse(String s) { Json j = new Json(s); Object v = j.value(); j.ws(); if (j.i != s.length()) throw new IllegalArgumentException("JSON: extra text"); return v; }
        void ws() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
        Object value() {
            ws();
            if (i >= s.length()) throw new IllegalArgumentException("JSON: unexpected end");
            char c = s.charAt(i);
            if (c == '{') {
                i++; Map<String, Object> m = new LinkedHashMap<>(); ws();
                if (s.charAt(i) == '}') { i++; return m; }
                while (true) { ws(); String k = string(); ws(); expect(':'); m.put(k, value()); ws(); if (s.charAt(i) == ',') { i++; continue; } expect('}'); return m; }
            }
            if (c == '[') {
                i++; List<Object> l = new ArrayList<>(); ws();
                if (s.charAt(i) == ']') { i++; return l; }
                while (true) { l.add(value()); ws(); if (s.charAt(i) == ',') { i++; continue; } expect(']'); return l; }
            }
            if (c == '"') return string();
            if (s.startsWith("true", i)) { i += 4; return true; }
            if (s.startsWith("false", i)) { i += 5; return false; }
            if (s.startsWith("null", i)) { i += 4; return null; }
            int st = i;
            while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
            String n = s.substring(st, i);
            if (n.isEmpty()) throw new IllegalArgumentException("JSON: unexpected " + c);
            if (n.matches("-?\\d+")) { long l = Long.parseLong(n); return l == (int) l ? (Object) (int) l : (Object) l; }
            return Double.parseDouble(n);
        }
        void expect(char c) { if (s.charAt(i) != c) throw new IllegalArgumentException("JSON: expected " + c); i++; }
        String string() {
            expect('"');
            StringBuilder b = new StringBuilder();
            while (true) {
                char c = s.charAt(i++);
                if (c == '"') return b.toString();
                if (c != '\\') { b.append(c); continue; }
                char e = s.charAt(i++);
                switch (e) {
                    case 'n' -> b.append('\n'); case 't' -> b.append('\t'); case 'r' -> b.append('\r'); case 'b' -> b.append('\b'); case 'f' -> b.append('\f');
                    case 'u' -> { b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; }
                    default -> b.append(e);
                }
            }
        }
        static String write(Object v) { StringBuilder b = new StringBuilder(); write(b, v); return b.toString(); }
        static void write(StringBuilder b, Object v) {
            if (v == null) b.append("null");
            else if (v instanceof String s) str(b, s);
            else if (v instanceof Number || v instanceof Boolean) b.append(v);
            else if (v instanceof Map<?, ?> m) {
                b.append('{'); boolean f = true;
                for (Map.Entry<?, ?> e : m.entrySet()) { if (!f) b.append(','); f = false; str(b, String.valueOf(e.getKey())); b.append(':'); write(b, e.getValue()); }
                b.append('}');
            } else if (v instanceof Collection<?> c) {
                b.append('['); boolean f = true;
                for (Object o : c) { if (!f) b.append(','); f = false; write(b, o); }
                b.append(']');
            } else str(b, v.toString());
        }
        static void str(StringBuilder b, String s) {
            b.append('"');
            for (int k = 0; k < s.length(); k++) {
                char c = s.charAt(k);
                switch (c) {
                    case '"' -> b.append("\\\""); case '\\' -> b.append("\\\\"); case '\n' -> b.append("\\n"); case '\r' -> b.append("\\r"); case '\t' -> b.append("\\t");
                    default -> { if (c < 0x20) b.append(String.format("\\u%04x", (int) c)); else b.append(c); }
                }
            }
            b.append('"');
        }
    }
}
