import { describe, expect, it } from 'vitest';
import { formatInstruction } from './redcodeFormat';

describe('formatInstruction', () => {
  it('formats DAT.F #0, #0', () => {
    expect(formatInstruction(0, 4, 0, 0, 0, 0)).toBe('DAT.F #0, #0');
  });

  it('formats MOV.I $0, $1', () => {
    expect(formatInstruction(1, 6, 1, 0, 1, 1)).toBe('MOV.I $0, $1');
  });

  it('formats ADD.AB #4, $3 (Dwarf-style)', () => {
    expect(formatInstruction(2, 2, 0, 4, 1, 3)).toBe('ADD.AB #4, $3');
  });

  it('handles all addressing modes', () => {
    expect(formatInstruction(1, 6, 0, 1, 0, 2)).toBe('MOV.I #1, #2');
    expect(formatInstruction(1, 6, 1, 1, 1, 2)).toBe('MOV.I $1, $2');
    expect(formatInstruction(1, 6, 2, 1, 2, 2)).toBe('MOV.I *1, *2');
    expect(formatInstruction(1, 6, 3, 1, 3, 2)).toBe('MOV.I @1, @2');
    expect(formatInstruction(1, 6, 4, 1, 4, 2)).toBe('MOV.I {1, {2');
    expect(formatInstruction(1, 6, 5, 1, 5, 2)).toBe('MOV.I }1, }2');
    expect(formatInstruction(1, 6, 6, 1, 6, 2)).toBe('MOV.I <1, <2');
    expect(formatInstruction(1, 6, 7, 1, 7, 2)).toBe('MOV.I >1, >2');
  });

  it('handles negative values', () => {
    expect(formatInstruction(7, 0, 1, -5, 1, 0)).toBe('JMP.A $-5, $0');
  });

  it('falls back to ??? for invalid opcode', () => {
    expect(formatInstruction(99, 0, 0, 0, 0, 0)).toBe('???.A #0, #0');
  });

  it('falls back to ? for invalid modifier', () => {
    expect(formatInstruction(0, 99, 0, 0, 0, 0)).toBe('DAT.? #0, #0');
  });

  it('falls back to ? for invalid addressing mode', () => {
    expect(formatInstruction(0, 0, 99, 0, 0, 0)).toBe('DAT.A ?0, #0');
  });
});
