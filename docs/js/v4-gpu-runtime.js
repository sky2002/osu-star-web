import { CancelledError, checkCancelled, untilCancelled } from './task-control.js';

export const smallChart = 1000;
const readoutBytes = 3750 * 64 * 5 * Float32Array.BYTES_PER_ELEMENT;

export function isFallbackAdapter(adapter) {
  return Boolean(adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter);
}

export function backendMode(search = globalThis.location?.search) {
  const value = new URLSearchParams(search).get('backend');
  return value === 'webgpu' || value === 'wasm' ? value : 'auto';
}

// A single device owns its weight buffers. Serialize its validation scopes
// across charts, including overlapping requests during a change of rate.
export class DeviceRoute {
  constructor(open, available = () => globalThis.navigator?.gpu) {
    this.open = open;
    this.available = available;
    this.tail = Promise.resolve();
    this.state = null;
    this.closed = false;
  }

  async connect(isCancelled, hardwareOnly) {
    if (this.state) return hardwareOnly && this.state.isFallback ? null : this.state;
    const gpu = this.available();
    if (!gpu) return null;
    const adapter = await untilCancelled(gpu.requestAdapter({ powerPreference: 'high-performance' }), isCancelled);
    checkCancelled(isCancelled);
    if (!adapter) return null;
    const isFallback = isFallbackAdapter(adapter);
    if (hardwareOnly && isFallback) return null;
    const limits = adapter.limits;
    if (limits.maxComputeInvocationsPerWorkgroup < 256 || limits.maxComputeWorkgroupSizeX < 256 ||
        limits.maxStorageBuffersPerShaderStage < 8 || limits.maxStorageBufferBindingSize < readoutBytes) return null;
    const requested = adapter.requestDevice().then(device => {
      if (isCancelled?.()) {
        device.destroy();
        throw new CancelledError();
      }
      return device;
    });
    const device = await untilCancelled(requested, isCancelled);
    const state = { device, isFallback, program: null, stopped: false };
    this.state = state;
    let signalFault;
    let closed = false;
    state.fault = new Promise(resolve => { signalFault = resolve; });
    const fault = event => {
      event?.preventDefault?.();
      if (!state.stopped) {
        state.stopped = true;
        signalFault(null);
      }
    };
    device.lost.then(fault, fault);
    device.addEventListener('uncapturederror', fault);
    state.close = () => {
      if (closed) return;
      closed = true;
      if (this.state === state) this.state = null;
      fault();
      device.removeEventListener('uncapturederror', fault);
      try { state.program?.dispose(); } catch {}
      try { device.destroy(); } catch {}
    };
    return state;
  }

  close() {
    // Stop admission synchronously. Already queued jobs own the device until
    // the tail settles. A later engine load gets a separate route.
    if (this.closed) return this.tail;
    this.closed = true;
    this.tail = this.tail.then(() => this.state?.close());
    return this.tail;
  }

  async attempt(mode, count, job, isCancelled, hardwareOnly = false) {
    checkCancelled(isCancelled);
    if (this.closed || mode === 'wasm' || (mode === 'auto' && count < smallChart)) return null;
    const work = this.tail.then(async () => {
      checkCancelled(isCancelled);
      let state;
      try {
        state = await this.connect(isCancelled, hardwareOnly);
        if (!state) return null;
        checkCancelled(isCancelled);
        if (state.stopped) { state.close(); return null; }
        const {device} = state;
        const execute = async () => {
          for (const kind of ['out-of-memory', 'internal', 'validation']) device.pushErrorScope(kind);
          try {
            if (!state.program) {
              checkCancelled(isCancelled);
              const program = await this.open(device);
              if (state.stopped) { program.dispose(); return null; }
              state.program = program;
            }
            checkCancelled(isCancelled);
            return await job(device, state.program);
          } finally {
            const errors = await Promise.all([device.popErrorScope(), device.popErrorScope(), device.popErrorScope()]);
            if (errors.some(Boolean)) throw new Error('设备计算失败');
          }
        };
        const value = await untilCancelled(Promise.race([execute(), state.fault]), isCancelled);
        checkCancelled(isCancelled);
        if (state.stopped || !value) { state.close(); return null; }
        return value;
      } catch (error) {
        state?.close();
        checkCancelled(isCancelled);
        if (error instanceof CancelledError) throw error;
        return null;
      }
    });
    this.tail = work.catch(() => {});
    return untilCancelled(work, isCancelled);
  }
}
