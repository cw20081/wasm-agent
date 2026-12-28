const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function temperature(word) {
  const counts = Math.floor(word / 16);
  return counts >= 2048 ? counts - 4096 : counts;
}

// Drive setup, rising edge and idle separately to catch asynchronous reset and glitches.
const bench = `module tb;
reg clk=0,rst_n=0,valid=0;
reg [15:0] word_in;
wire signed [15:0] sample;
temp_rx dut(.clk(clk),.rst_n(rst_n),.valid(valid),.word_in(word_in),.sample(sample));
integer i;
task tick(input r,input v,input [15:0] w);
begin
 rst_n=r;valid=v;word_in=w;#1;
 $write("%0d ",sample);
 clk=1;#1;$display("%0d",sample);
 clk=0;#1;
end
endtask
initial begin
 tick(0,1,16'h7ff0);
 for(i=0;i<65536;i=i+1) begin
  tick(1,1,i);
  if(i%127==0) tick(1,0,~i);
  if(i%509==0) tick(0,1,16'h8000);
 end
 tick(0,0,0);
 tick(1,0,16'h7ff0);
end
endmodule`;

function verifyTrace(trace) {
  const lines = trace.trim().split('\n');
  let prior,
    cycle = 0;
  function check(word, expected, rst = 1, valid = 1) {
    const [before, after] = (lines[cycle] || '').trim().split(/\s+/);
    if (cycle && Number(before) !== prior)
      throw Error(
        'RTL changed before rising edge at cycle ' +
          cycle +
          ', prior sample ' +
          prior +
          ', got ' +
          before,
      );
    if (Number(after) !== expected)
      throw Error(
        'RTL cycle ' +
          cycle +
          ' rst_n=' +
          rst +
          ' valid=' +
          valid +
          ' previous=' +
          prior +
          ' word 0x' +
          word.toString(16) +
          ' expected ' +
          expected +
          ' got ' +
          after,
      );
    prior = expected;
    cycle++;
  }
  check(32752, 0, 0, 1);
  for (let word = 0; word < 65536; word++) {
    check(word, temperature(word));
    if (word % 127 === 0) check(65535 - word, prior, 1, 0);
    if (word % 509 === 0) check(32768, 0, 0, 1);
  }
  check(0, 0, 0, 0);
  check(32752, 0, 1, 0);
  if (cycle !== lines.length) throw Error('Unexpected RTL output length');
  return cycle;
}

function verify(blocks, output) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmp102-'));
  const run = (bin, args) =>
    execFileSync(bin, args, {
      cwd: dir,
      timeout: 15000,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  try {
    if (blocks.length !== 2) throw Error('Expected two code blocks');
    const [c, sv] = blocks;
    if (
      /[#\\]|%:|\?\?=/.test(c.replace(/^\s*#include\s*<stdint.h>\s*$/gm, '')) ||
      /[`\\]|\$(?!(?:signed|unsigned)\b)/.test(sv)
    )
      throw Error('Use only stdint.h and synthesizable RTL without directives or system tasks');
    fs.writeFileSync(path.join(dir, 'decode.c'), c);
    fs.writeFileSync(path.join(dir, 'temp_rx.sv'), sv);
    fs.writeFileSync(path.join(dir, 'tb.sv'), bench);
    run('clang', [
      '--target=wasm32',
      '-ffreestanding',
      '-std=c11',
      '-Wall',
      '-Werror',
      '-O2',
      '-c',
      'decode.c',
      '-o',
      'decode.o',
    ]);
    run('clang', [
      '--target=arm-none-eabi',
      '-mcpu=cortex-m4',
      '-mthumb',
      '-ffreestanding',
      '-std=c11',
      '-Wall',
      '-Werror',
      '-O2',
      '-c',
      'decode.c',
      '-o',
      'cortex-m4.o',
    ]);
    run('wasm-ld', ['--no-entry', '--export=decode', 'decode.o', '-o', 'decode.wasm']);
    run('iverilog', ['-g2012', '-s', 'tb', '-o', 'sim', 'temp_rx.sv', 'tb.sv']);
    const failures = [];
    try {
      run(process.execPath, [
        '-e',
        `
 const m=new WebAssembly.Module(require('node:fs').readFileSync('decode.wasm'));
 const {decode}=new WebAssembly.Instance(m,{}).exports;
 ${temperature.toString()}
 for(let word=0;word<65536;word++){
 const value=decode(word>>>8,word&255);
 if(value!==temperature(word)){console.error('C word 0x'+word.toString(16)+' expected '+temperature(word)+' got '+value);process.exit(1)}
 }`,
      ]);
    } catch (e) {
      if (e.code === 'ENOENT') throw e;
      failures.push(String(e.stderr || e.message).slice(0, 200));
    }
    let cycles;
    try {
      cycles = verifyTrace(run('vvp', ['sim']));
    } catch (e) {
      if (e.code === 'ENOENT') throw e;
      failures.push(String(e.stderr || e.message).slice(0, 200));
    }
    if (failures.length) return { ok: false, problem: failures.join(' ') };
    for (const name of ['proof.sv', 'check.ys'])
      fs.copyFileSync(path.join(__dirname, 'tests/firmware', name), path.join(dir, name));
    if (process.env.DEV_ARM_EMULATION === '1') {
      const arm = run('python3', [path.join(__dirname, 'tests/firmware/arm_check.py')]);
      if (!arm.includes('PASS Cortex-M4')) throw Error('Cortex-M4 validation did not finish');
    }
    const proof = run('yosys', ['-s', 'check.ys']);
    if (!proof.includes('SAT proof finished - no model found: SUCCESS'))
      throw Error('No proof of sequential equivalence');
    fs.writeFileSync(path.join(dir, 'synthesis.log'), proof);
    run('iverilog', ['-g2012', '-s', 'tb', '-o', 'net_sim', 'gate_netlist.v', 'tb.sv']);
    verifyTrace(run('vvp', ['net_sim']));

    if (output)
      for (const file of [
        'decode.c',
        'temp_rx.sv',
        'tb.sv',
        'decode.wasm',
        'cortex-m4.o',
        'synthesis.log',
        'gate_netlist.v',
        'proof.sv',
        'check.ys',
      ])
        fs.copyFileSync(path.join(dir, file), path.join(output, file));
    return {
      ok: true,
      words: 65536,
      cycles,
      netlistCycles: cycles,
      proof: true,
      armEmulated: process.env.DEV_ARM_EMULATION === '1',
    };
  } catch (e) {
    if (e.code === 'ENOENT') throw e;
    return { ok: false, problem: String(e.stderr || e.message).slice(0, 440) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
module.exports = { verify };
