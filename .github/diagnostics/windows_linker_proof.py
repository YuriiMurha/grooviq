"""Read linker identity from the named linker module in an executable's PDB."""

import mmap
import struct
from pathlib import Path, PureWindowsPath


def need(condition, message):
    if not condition:
        raise ValueError(message)


def u16(data, offset):
    return struct.unpack_from("<H", data, offset)[0]


def u32(data, offset):
    return struct.unpack_from("<I", data, offset)[0]


def codeview(executable):
    """Return the PE CodeView GUID, age and PDB name, or None without CodeView."""
    with executable.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as pe:
        header = u32(pe, 0x3C)
        need(pe[:2] == b"MZ" and pe[header:header + 6] == b"PE\0\0\x64\x86",
             "Expected an AMD64 PE image")
        optional = header + 24
        need(u16(pe, optional) == 0x20B and u32(pe, optional + 108) >= 7, "Expected PE32+ debug directory")
        rva, size = struct.unpack_from("<II", pe, optional + 112 + 6 * 8)
        if not (rva or size):
            return None
        section = optional + u16(pe, header + 20)
        debug = None
        for offset in range(section, section + 40 * u16(pe, header + 6), 40):
            address, raw_size, raw_offset = struct.unpack_from("<III", pe, offset + 12)
            if address <= rva and rva + size <= address + raw_size:
                debug = raw_offset + rva - address
                break
        need(debug is not None and size % 28 == 0 and debug + size <= len(pe), "Invalid PE debug directory")
        records = []
        for offset in range(debug, debug + size, 28):
            kind, length, _, pointer = struct.unpack_from("<IIII", pe, offset + 12)
            if kind == 2:
                record = pe[pointer:pointer + length]
                need(len(record) == length and length > 24 and record[:4] == b"RSDS" and b"\0" in record[24:],
                     "Invalid PE CodeView record")
                records.append((record[4:20], record[20:24], record[24:].split(b"\0", 1)[0].decode("utf-8")))
        need(len(records) <= 1, "Ambiguous PE CodeView record")
        return records[0] if records else None


def linker_module(pdb, guid, age):
    """Read MSF 7 stream 1 (identity), stream 3 (DBI), and the DBI linker module."""
    with pdb.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as msf:
        need(msf[:32] == b"Microsoft C/C++ MSF 7.00\r\n\x1aDS\0\0\0", "Expected an MSF 7 PDB")
        block, _, count, dir_size, _, map_block = struct.unpack_from("<6I", msf, 32)
        need(block in (512, 1024, 2048, 4096, 8192, 16384, 32768) and block * count == len(msf),
             "Invalid PDB block geometry")

        def blocks(data, offset, length):
            pages = (length + block - 1) // block
            return struct.unpack_from(f"<{pages}I", data, offset)

        def read_pages(pages, length):
            need(all(0 < page < count for page in pages), "PDB stream points outside the file")
            return b"".join(msf[page * block:(page + 1) * block] for page in pages)[:length]

        need((dir_size + block - 1) // block * 4 <= block, "Unsupported multi-page PDB directory map")
        directory = read_pages(blocks(msf, map_block * block, dir_size), dir_size)
        stream_count = u32(directory, 0)
        sizes = struct.unpack_from(f"<{stream_count}I", directory, 4)
        offsets = []
        cursor = 4 + stream_count * 4
        for size in sizes:
            offsets.append(cursor)
            if size != 0xFFFFFFFF:
                cursor += (size + block - 1) // block * 4
        need(cursor == len(directory) and stream_count > 3, "Invalid PDB stream directory")

        def prefix(index, length):
            need(index < stream_count and length <= sizes[index] != 0xFFFFFFFF, "Missing PDB stream")
            return read_pages(blocks(directory, offsets[index], length), length)

        info = prefix(1, 28)
        need(info[8:12] == age and info[12:28] == guid, "PE and PDB GUID or age differ")
        dbi = prefix(3, 64)
        need(dbi[:4] == b"\xff" * 4 and dbi[8:12] == age, "Invalid PDB DBI header")
        modules = prefix(3, 64 + u32(dbi, 24))
        cursor = 64
        matches = []
        while cursor < len(modules):
            name_start = cursor + 64
            name_end = modules.index(b"\0", name_start)
            object_end = modules.index(b"\0", name_end + 1)
            if modules[name_start:name_end] == b"* Linker *":
                index, size = struct.unpack_from("<HI", modules, cursor + 34)
                matches.append(prefix(index, size))
            cursor = (object_end + 4) & ~3
        need(cursor == len(modules) and len(matches) == 1, "Expected one PDB linker module")
        return matches[0]


def linker_record(module):
    need(u32(module, 0) == 4, "Expected C13 linker symbols")
    cursor = 4
    compiler = []
    executable = []
    while cursor < len(module):
        length, kind = struct.unpack_from("<HH", module, cursor)
        end = cursor + 2 + length
        need(length >= 2 and end <= len(module), "Truncated PDB linker symbol")
        data = module[cursor + 4:end]
        if kind == 0x113C:  # S_COMPILE3
            need(len(data) > 22 and data[0] == 7, "Expected linker language in S_COMPILE3")
            compiler.append(data[22:].split(b"\0", 1)[0].decode("ascii"))
        if kind == 0x113D:  # S_ENVBLOCK
            fields = data[1:].rstrip(b"\0").split(b"\0")
            need(len(fields) % 2 == 0, "Invalid linker environment block")
            executable.extend(value.decode("utf-8") for key, value in zip(fields[::2], fields[1::2])
                              if key == b"exe")
        cursor = end
    need(len(compiler) == len(executable) == 1, "Expected one linker version and executable record")
    return compiler[0], executable[0]


def linked_by(executable, *, pdb_root):
    record = codeview(executable)
    need(record is not None, f"Missing CodeView debug data in {executable.name}")
    guid, age, pdb_name = record
    # Cargo may link inside a package build directory. Never follow PDB paths outside the trial.
    recorded = Path(pdb_name)
    pdb = (recorded if recorded.is_absolute() else executable.with_name(PureWindowsPath(pdb_name).name)).resolve()
    need(pdb.is_relative_to(pdb_root.resolve()) and pdb.suffix.lower() == ".pdb", "PDB escaped the trial output")
    compiler, path = linker_record(linker_module(pdb, guid, age))
    return {"linker": compiler, "path": path, "pdb_guid": guid.hex(), "pdb_age": int.from_bytes(age, "little")}
