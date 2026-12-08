//! Instructions back to Redcode source (#200).
//!
//! The parser reads Redcode; this writes it. Evolved warriors (and anything
//! else built from `Instruction`s rather than typed) need to be readable,
//! saveable and editable in the Builder, so the output must parse back to
//! exactly the same instructions. To guarantee that, every instruction is
//! written fully explicit: modifier and both addressing modes are always
//! present (`MOV.I $0, $1`), so the parser's default-modifier inference and
//! single-operand shorthands never come into play. A test checks the round
//! trip for every opcode × modifier × mode × mode combination.

use crate::instruction::{AddressMode, Instruction, Modifier, Opcode, Operand};
use crate::parser::ParsedWarrior;
use std::fmt::{self, Display, Formatter, Write};

impl Opcode {
    /// The Redcode mnemonic, upper case (`MOV`).
    pub fn mnemonic(self) -> &'static str {
        match self {
            Opcode::Dat => "DAT",
            Opcode::Mov => "MOV",
            Opcode::Add => "ADD",
            Opcode::Sub => "SUB",
            Opcode::Mul => "MUL",
            Opcode::Div => "DIV",
            Opcode::Mod => "MOD",
            Opcode::Jmp => "JMP",
            Opcode::Jmz => "JMZ",
            Opcode::Jmn => "JMN",
            Opcode::Djn => "DJN",
            Opcode::Spl => "SPL",
            Opcode::Slt => "SLT",
            Opcode::Seq => "SEQ",
            Opcode::Sne => "SNE",
            Opcode::Nop => "NOP",
        }
    }
}

impl Modifier {
    /// The modifier as written after the dot (`I` in `MOV.I`).
    pub fn suffix(self) -> &'static str {
        match self {
            Modifier::A => "A",
            Modifier::B => "B",
            Modifier::AB => "AB",
            Modifier::BA => "BA",
            Modifier::F => "F",
            Modifier::X => "X",
            Modifier::I => "I",
        }
    }
}

impl AddressMode {
    /// The mode's prefix character (`#`, `$`, `*`, `@`, `{`, `}`, `<`, `>`).
    pub fn sigil(self) -> char {
        match self {
            AddressMode::Immediate => '#',
            AddressMode::Direct => '$',
            AddressMode::AIndirect => '*',
            AddressMode::BIndirect => '@',
            AddressMode::APredecrement => '{',
            AddressMode::APostincrement => '}',
            AddressMode::BPredecrement => '<',
            AddressMode::BPostincrement => '>',
        }
    }
}

impl Display for Opcode {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.write_str(self.mnemonic())
    }
}

impl Display for Modifier {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.write_str(self.suffix())
    }
}

impl Display for Operand {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        if self.value == i32::MIN {
            // The parser reads `-2147483648` as the negation of 2147483648,
            // which overflows; this expression is the same value.
            write!(f, "{}(-2147483647-1)", self.mode.sigil())
        } else {
            write!(f, "{}{}", self.mode.sigil(), self.value)
        }
    }
}

/// Fully explicit Redcode: `MOV.I $0, $1`.
impl Display for Instruction {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}.{} {}, {}",
            self.opcode, self.modifier, self.a, self.b
        )
    }
}

/// A metadata value on one line: the parser reads `;name` to end of line.
fn one_line(s: &str) -> String {
    s.split(['\r', '\n'])
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

impl ParsedWarrior {
    /// Writes the warrior as Redcode that `parse_warrior` reads back to the
    /// same instructions, start offset, name and author. Labels, comments
    /// and expressions in the original source are not kept: values are
    /// written as the resolved numbers.
    pub fn to_redcode(&self) -> String {
        let mut out = String::from(";redcode-94\n");
        if let Some(name) = self.name().map(one_line).filter(|n| !n.is_empty()) {
            let _ = writeln!(out, ";name {name}");
        }
        if let Some(author) = self.author().map(one_line).filter(|a| !a.is_empty()) {
            let _ = writeln!(out, ";author {author}");
        }
        if self.start_offset() != 0 {
            let _ = writeln!(out, "        ORG {}", self.start_offset());
        }
        for ins in self.instructions() {
            let _ = writeln!(out, "        {ins}");
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::SplitMix64;
    use crate::parser::parse_warrior;

    const OPCODES: [Opcode; 16] = [
        Opcode::Dat,
        Opcode::Mov,
        Opcode::Add,
        Opcode::Sub,
        Opcode::Mul,
        Opcode::Div,
        Opcode::Mod,
        Opcode::Jmp,
        Opcode::Jmz,
        Opcode::Jmn,
        Opcode::Djn,
        Opcode::Spl,
        Opcode::Slt,
        Opcode::Seq,
        Opcode::Sne,
        Opcode::Nop,
    ];
    const MODIFIERS: [Modifier; 7] = [
        Modifier::A,
        Modifier::B,
        Modifier::AB,
        Modifier::BA,
        Modifier::F,
        Modifier::X,
        Modifier::I,
    ];
    const MODES: [AddressMode; 8] = [
        AddressMode::Immediate,
        AddressMode::Direct,
        AddressMode::AIndirect,
        AddressMode::BIndirect,
        AddressMode::APredecrement,
        AddressMode::APostincrement,
        AddressMode::BPredecrement,
        AddressMode::BPostincrement,
    ];

    // Keep the tables above complete: a new variant fails to compile here.
    #[allow(dead_code)]
    fn tables_are_exhaustive(o: Opcode, m: Modifier, a: AddressMode) {
        match o {
            Opcode::Dat
            | Opcode::Mov
            | Opcode::Add
            | Opcode::Sub
            | Opcode::Mul
            | Opcode::Div
            | Opcode::Mod
            | Opcode::Jmp
            | Opcode::Jmz
            | Opcode::Jmn
            | Opcode::Djn
            | Opcode::Spl
            | Opcode::Slt
            | Opcode::Seq
            | Opcode::Sne
            | Opcode::Nop => {}
        }
        match m {
            Modifier::A
            | Modifier::B
            | Modifier::AB
            | Modifier::BA
            | Modifier::F
            | Modifier::X
            | Modifier::I => {}
        }
        match a {
            AddressMode::Immediate
            | AddressMode::Direct
            | AddressMode::AIndirect
            | AddressMode::BIndirect
            | AddressMode::APredecrement
            | AddressMode::APostincrement
            | AddressMode::BPredecrement
            | AddressMode::BPostincrement => {}
        }
    }

    #[test]
    fn writes_fully_explicit_instructions() {
        let w = parse_warrior("MOV 0, 1").unwrap();
        assert_eq!(w.instructions()[0].to_string(), "MOV.I $0, $1");
        let w = parse_warrior("DAT -1").unwrap();
        assert_eq!(w.instructions()[0].to_string(), "DAT.F #0, $-1");
        let w = parse_warrior("JMP @-2").unwrap();
        assert_eq!(w.instructions()[0].to_string(), "JMP.B @-2, $0");
    }

    /// Every opcode × modifier × A-mode × B-mode (7168 instructions), with
    /// seeded values including negatives and extremes, survives a round
    /// trip through source.
    #[test]
    fn every_instruction_shape_round_trips() {
        let mut rng = SplitMix64::new(200);
        let mut value = || -> i32 {
            match rng.next_u64() % 8 {
                0 => 0,
                1 => i32::MAX,
                2 => i32::MIN,
                3 => -1,
                _ => (rng.next_u64() % 20_001) as i32 - 10_000,
            }
        };
        let mut instructions = Vec::new();
        for &opcode in &OPCODES {
            for &modifier in &MODIFIERS {
                for &am in &MODES {
                    for &bm in &MODES {
                        instructions.push(Instruction {
                            opcode,
                            modifier,
                            a: Operand {
                                mode: am,
                                value: value(),
                            },
                            b: Operand {
                                mode: bm,
                                value: value(),
                            },
                        });
                    }
                }
            }
        }
        assert_eq!(instructions.len(), 16 * 7 * 8 * 8);
        let source: String = instructions.iter().map(|i| format!("{i}\n")).collect();
        let parsed = parse_warrior(&source).unwrap();
        assert_eq!(parsed.instructions(), instructions.as_slice());
    }

    #[test]
    fn i32_min_round_trips() {
        // The one value without a positive counterpart, on its own.
        let ins = Instruction {
            opcode: Opcode::Dat,
            modifier: Modifier::F,
            a: Operand {
                mode: AddressMode::Immediate,
                value: i32::MIN,
            },
            b: Operand {
                mode: AddressMode::Direct,
                value: 0,
            },
        };
        let parsed = parse_warrior(&format!("{ins}\n"));
        assert_eq!(parsed.map(|p| p.instructions()[0]), Ok(ins));
    }

    #[test]
    fn whole_warriors_round_trip_with_metadata_and_start() {
        let source = ";redcode-94
;name  Dwarf
;author A. K. Dewdney
step    EQU 4
        ORG loop
bomb    DAT #0
loop    ADD #step, bomb
        MOV bomb, @bomb
        JMP loop
";
        let w = parse_warrior(source).unwrap();
        let written = w.to_redcode();
        let back = parse_warrior(&written).unwrap();
        assert_eq!(back.instructions(), w.instructions());
        assert_eq!(back.start_offset(), 1);
        assert_eq!(back.name(), Some("Dwarf"));
        assert_eq!(back.author(), Some("A. K. Dewdney"));
        // Idempotent: writing the re-parsed warrior gives the same text.
        assert_eq!(back.to_redcode(), written);
    }

    #[test]
    fn metadata_stays_on_one_line() {
        // A name with a line break can't smuggle an instruction into the
        // written source.
        assert_eq!(one_line("evil\nMOV 0, 1"), "evil MOV 0, 1");
        assert_eq!(one_line(" \r\n "), "");
        let w = parse_warrior("DAT 0").unwrap();
        assert_eq!(w.to_redcode(), ";redcode-94\n        DAT.F #0, $0\n");
    }
}
