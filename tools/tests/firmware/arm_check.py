"""Exercise a freestanding decode() object with the Cortex-M4 ABI in Unicorn 2."""
from pathlib import Path
import struct
import subprocess

from unicorn import Uc, UC_ARCH_ARM, UC_MODE_THUMB, UC_MODE_MCLASS, UC_PROT_READ, UC_PROT_EXEC, UC_PROT_WRITE
from unicorn.arm_const import (
    UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_SP, UC_ARM_REG_PC,
    UC_ARM_REG_LR, UC_CPU_ARM_CORTEX_M4,
)


def check():
    subprocess.run([
        'llvm-objcopy', '-O', 'binary', '--only-section=.text', 'cortex-m4.o', 'decode.bin'
    ], check=True)
    symbols = subprocess.check_output(['llvm-nm', 'cortex-m4.o'], text=True)
    entry = int(next(line.split()[0] for line in symbols.splitlines() if line.endswith(' T decode')), 16)
    cpu = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
    cpu.ctl_set_cpu_model(UC_CPU_ARM_CORTEX_M4)
    cpu.mem_map(0x1000, 4096, UC_PROT_READ | UC_PROT_EXEC)
    cpu.mem_map(0x20000000, 4096, UC_PROT_READ | UC_PROT_WRITE)
    cpu.mem_write(0x1000, Path('decode.bin').read_bytes())
    for word in range(65536):
        cpu.reg_write(UC_ARM_REG_SP, 0x20001000)
        cpu.reg_write(UC_ARM_REG_LR, 0x1f01)
        cpu.reg_write(UC_ARM_REG_R0, word >> 8)
        cpu.reg_write(UC_ARM_REG_R1, word & 255)
        cpu.emu_start(0x1001 + entry, 0x1f00, count=100)
        expected = struct.unpack('>h', word.to_bytes(2, 'big'))[0] // 16
        if cpu.reg_read(UC_ARM_REG_PC) != 0x1f00 or cpu.reg_read(UC_ARM_REG_SP) != 0x20001000:
            raise RuntimeError(f'Incorrect return for input {word:#06x}')
        if cpu.reg_read(UC_ARM_REG_R0) != expected & 0xffffffff:
            raise ValueError(f'ARM input {word:#06x} expected {expected}, got {cpu.reg_read(UC_ARM_REG_R0)}')
    print('PASS Cortex-M4 Thumb, all 65536 register values')


if __name__ == '__main__':
    check()
