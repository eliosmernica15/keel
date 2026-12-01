"""Terminal PTY/ConPTY management for cross-platform terminal support.

Provides:
- Terminal creation with proper PTY (Linux/macOS) or ConPTY (Windows)
- Terminal lifecycle management (create, list, get, resize, close)
- WebSocket bridge for terminal I/O
"""

from __future__ import annotations

import os
import sys
import threading
import time
import uuid
import json
import select
import signal
import subprocess
import struct
import shlex
from dataclasses import dataclass, field
from typing import Optional, Dict, List, Callable, Any
from pathlib import Path
from queue import Queue, Empty

# Platform detection
IS_WINDOWS = os.name == "nt"
IS_LINUX = sys.platform.startswith("linux")
IS_MACOS = sys.platform == "darwin"
IS_POSIX = not IS_WINDOWS

# Platform-specific imports
if IS_POSIX:
    import fcntl
    import termios

if IS_WINDOWS:
    import ctypes
    from ctypes import wintypes
    import msvcrt


@dataclass
class TerminalSize:
    """Terminal dimensions."""
    cols: int = 80
    rows: int = 24
    width: int = 0
    height: int = 0


@dataclass
class Terminal:
    """Terminal instance with PTY/ConPTY backend."""
    id: str
    pid: int
    cwd: str
    shell: str
    command: str
    size: TerminalSize
    created_at: float
    master_fd: Optional[int] = None
    process: Optional[subprocess.Popen] = None
    # Windows ConPTY specific
    conpty_handle: Optional[int] = None
    conpty_pipe_in: Optional[int] = None
    conpty_pipe_out: Optional[int] = None
    # Threading
    reader_thread: Optional[threading.Thread] = None
    writer_thread: Optional[threading.Thread] = None
    output_queue: Queue = field(default_factory=Queue)
    closed: bool = False
    exit_code: Optional[int] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "pid": self.pid,
            "cwd": self.cwd,
            "shell": self.shell,
            "command": self.command,
            "size": {"cols": self.size.cols, "rows": self.size.rows},
            "created_at": self.created_at,
            "running": not self.closed,
            "exit_code": self.exit_code,
        }


class TerminalManager:
    """Manages terminal instances."""

    def __init__(self):
        self._terminals: Dict[str, Terminal] = {}
        self._lock = threading.Lock()
        self._max_terminals = 32

    def create(self, cwd: str, shell: str = "", command: str = "",
               cols: int = 80, rows: int = 24) -> Terminal:
        """Create a new terminal with PTY/ConPTY."""
        with self._lock:
            running = sum(1 for t in self._terminals.values() if not t.closed)
            if running >= self._max_terminals:
                raise RuntimeError(f"Maximum terminals ({self._max_terminals}) reached")

            term_id = str(uuid.uuid4())[:8]
            terminal = Terminal(
                id=term_id,
                pid=0,
                cwd=cwd,
                shell=shell or self._default_shell(),
                command=command,
                size=TerminalSize(cols=cols, rows=rows),
                created_at=time.time(),
            )
            self._terminals[term_id] = terminal

        # Spawn the terminal process
        self._spawn_terminal(terminal)
        return terminal

    def _default_shell(self) -> str:
        if IS_WINDOWS:
            return "powershell"
        return os.environ.get("SHELL", "/bin/bash")

    def _spawn_terminal(self, terminal: Terminal) -> None:
        """Spawn the terminal process with PTY/ConPTY."""
        if IS_WINDOWS:
            self._spawn_windows_conpty(terminal)
        else:
            self._spawn_posix_pty(terminal)

    def _spawn_posix_pty(self, terminal: Terminal) -> None:
        """Spawn terminal using POSIX pty (Linux/macOS)."""
        master_fd, slave_fd = os.openpty()

        # Set terminal size
        winsize = struct.pack("HHHH", terminal.size.rows, terminal.size.cols, 0, 0)
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, winsize)

        # Prepare environment
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"

        # Determine shell command
        shell_cmd = self._get_shell_command(terminal.shell, terminal.command)

        try:
            # Fork and exec
            pid = os.fork()
            if pid == 0:
                # Child process
                os.setsid()
                os.dup2(slave_fd, 0)
                os.dup2(slave_fd, 1)
                os.dup2(slave_fd, 2)
                os.close(master_fd)
                os.close(slave_fd)

                # Execute shell
                os.execvpe(shell_cmd[0], shell_cmd, env)
                os._exit(1)

            # Parent process
            os.close(slave_fd)
            terminal.pid = pid
            terminal.master_fd = master_fd

            # Start reader thread
            terminal.reader_thread = threading.Thread(
                target=self._reader_loop_posix,
                args=(terminal,),
                daemon=True,
                name=f"term-reader-{terminal.id}"
            )
            terminal.reader_thread.start()

        except Exception as e:
            os.close(master_fd)
            os.close(slave_fd)
            raise RuntimeError(f"Failed to spawn terminal: {e}")

    def _get_shell_command(self, shell: str, command: str) -> List[str]:
        """Get shell command array."""
        shell = shell.lower()
        if command:
            if shell in ("cmd", "command"):
                return ["cmd.exe", "/c", command]
            elif shell in ("powershell", "pwsh"):
                return ["powershell", "-NoProfile", "-NonInteractive", "-Command", command]
            else:
                return [shell, "-c", command]

        # Interactive shell
        if IS_WINDOWS:
            if shell in ("cmd", "command"):
                return ["cmd.exe"]
            elif shell in ("powershell", "pwsh"):
                return ["powershell", "-NoProfile"]
            else:
                return ["powershell", "-NoProfile"]
        else:
            return [shell, "-i"]

    def _spawn_windows_conpty(self, terminal: Terminal) -> None:
        """Spawn terminal using Windows ConPTY API."""

        # Load kernel32
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

        # ConPTY constants
        CREATE_PSEUDO_CONSOLE = 0x00000001
        PSEUDOCONSOLE_INHERIT_CURSOR = 0x00000001

        # COORD structure
        class COORD(ctypes.Structure):
            _fields_ = [("X", wintypes.SHORT), ("Y", wintypes.SHORT)]

        # PROCESS_INFORMATION structure
        class PROCESS_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("hProcess", wintypes.HANDLE),
                ("hThread", wintypes.HANDLE),
                ("dwProcessId", wintypes.DWORD),
                ("dwThreadId", wintypes.DWORD),
            ]

        # STARTUPINFOEX structure
        class STARTUPINFOEX(ctypes.Structure):
            _fields_ = [
                ("StartupInfo", ctypes.c_byte * 104),  # STARTUPINFO size
                ("lpAttributeList", ctypes.c_void_p),
            ]

        # Create pipes for ConPTY communication
        pipe_in_read, pipe_in_write = self._create_pipe()
        pipe_out_read, pipe_out_write = self._create_pipe()

        # Set up ConPTY size
        size = COORD(terminal.size.cols, terminal.size.rows)

        # Create Pseudo Console
        hpc = wintypes.HANDLE()
        # We need to use CreatePseudoConsole from Windows 10 1809+
        try:
            CreatePseudoConsole = kernel32.CreatePseudoConsole
            CreatePseudoConsole.argtypes = [COORD, wintypes.HANDLE, wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
            CreatePseudoConsole.restype = wintypes.HRESULT

            hr = CreatePseudoConsole(size, pipe_in_read, pipe_out_write, 0, ctypes.byref(hpc))
            if hr != 0:
                raise RuntimeError(f"CreatePseudoConsole failed: {hr}")
        except AttributeError:
            # Fallback: use regular console with pipes
            return self._spawn_windows_fallback(terminal, pipe_in_read, pipe_in_write, pipe_out_read, pipe_out_write)

        # Prepare command
        shell_cmd = self._get_shell_command(terminal.shell, terminal.command)
        cmdline = " ".join(self._quote_arg(arg) for arg in shell_cmd)

        # Set up STARTUPINFOEX
        si = STARTUPINFOEX()
        si.StartupInfo.cb = ctypes.sizeof(STARTUPINFOEX)

        # Create attribute list for ConPTY
        attr_list = ctypes.c_void_p()
        InitializeProcThreadAttributeList = kernel32.InitializeProcThreadAttributeList
        InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.c_size_t)]
        InitializeProcThreadAttributeList.restype = wintypes.BOOL

        size = ctypes.c_size_t(0)
        InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(size))
        attr_list = ctypes.create_string_buffer(size.value)
        InitializeProcThreadAttributeList(attr_list, 1, 0, ctypes.byref(size))

        PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016
        UpdateProcThreadAttribute = kernel32.UpdateProcThreadAttribute
        UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, wintypes.DWORD, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t)]
        UpdateProcThreadAttribute.restype = wintypes.BOOL

        UpdateProcThreadAttribute(attr_list, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hpc, ctypes.sizeof(wintypes.HANDLE), None, None)
        si.lpAttributeList = ctypes.cast(attr_list, ctypes.c_void_p)

        # Create process
        pi = PROCESS_INFORMATION()
        CREATE_UNICODE_ENVIRONMENT = 0x00000400
        EXTENDED_STARTUPINFO_PRESENT = 0x00080000

        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env_block = self._make_env_block(env)

        CreateProcessW = kernel32.CreateProcessW
        CreateProcessW.argtypes = [
            wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p,
            wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR,
            ctypes.POINTER(STARTUPINFOEX), ctypes.POINTER(PROCESS_INFORMATION)
        ]
        CreateProcessW.restype = wintypes.BOOL

        cwd_w = terminal.cwd if terminal.cwd else None
        success = CreateProcessW(
            None, cmdline, None, None, True,
            CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
            env_block, cwd_w, ctypes.byref(si), ctypes.byref(pi)
        )

        if not success:
            error = ctypes.get_last_error()
            kernel32.ClosePseudoConsole(hpc)
            raise RuntimeError(f"CreateProcessW failed: {error}")

        # Close attribute list
        DeleteProcThreadAttributeList = kernel32.DeleteProcThreadAttributeList
        DeleteProcThreadAttributeList.argtypes = [ctypes.c_void_p]
        DeleteProcThreadAttributeList(attr_list)

        # Store handles
        terminal.pid = pi.dwProcessId
        terminal.conpty_handle = hpc
        terminal.conpty_pipe_in = pipe_in_write  # We write to this
        terminal.conpty_pipe_out = pipe_out_read  # We read from this

        # Close unused handles
        kernel32.CloseHandle(pi.hThread)
        os.close(pipe_in_read)
        os.close(pipe_out_write)

        # Start reader thread
        terminal.reader_thread = threading.Thread(
            target=self._reader_loop_windows,
            args=(terminal,),
            daemon=True,
            name=f"term-reader-{terminal.id}"
        )
        terminal.reader_thread.start()

        # Start writer thread
        terminal.writer_thread = threading.Thread(
            target=self._writer_loop_windows,
            args=(terminal,),
            daemon=True,
            name=f"term-writer-{terminal.id}"
        )
        terminal.writer_thread.start()

    def _create_pipe(self) -> tuple:
        """Create a pipe pair."""
        r, w = os.pipe()
        # Make handles inheritable
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        for handle in (r, w):
            h = msvcrt.get_osfhandle(handle)
            kernel32.SetHandleInformation(h, 1, 1)
        return r, w

    def _spawn_windows_fallback(self, terminal: Terminal,
                                pipe_in_read, pipe_in_write, pipe_out_read, pipe_out_write) -> None:
        """Fallback for older Windows without ConPTY."""
        shell_cmd = self._get_shell_command(terminal.shell, terminal.command)

        # Use subprocess with pipes
        proc = subprocess.Popen(
            shell_cmd,
            cwd=terminal.cwd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NO_WINDOW,
            env={**os.environ, "TERM": "xterm-256color"}
        )

        terminal.pid = proc.pid
        terminal.process = proc
        terminal.conpty_pipe_in = proc.stdin.fileno() if proc.stdin else -1
        terminal.conpty_pipe_out = proc.stdout.fileno() if proc.stdout else -1

        # Start reader thread
        terminal.reader_thread = threading.Thread(
            target=self._reader_loop_windows_fallback,
            args=(terminal,),
            daemon=True,
            name=f"term-reader-{terminal.id}"
        )
        terminal.reader_thread.start()

        # Start writer thread
        terminal.writer_thread = threading.Thread(
            target=self._writer_loop_windows_fallback,
            args=(terminal,),
            daemon=True,
            name=f"term-writer-{terminal.id}"
        )
        terminal.writer_thread.start()

    def _reader_loop_posix(self, terminal: Terminal) -> None:
        """Read from PTY master and queue output."""
        master_fd = terminal.master_fd
        while not terminal.closed:
            try:
                ready, _, _ = select.select([master_fd], [], [], 0.1)
                if ready:
                    data = os.read(master_fd, 4096)
                    if not data:
                        break
                    terminal.output_queue.put(data)
                else:
                    continue
            except (OSError, ValueError):
                break

        # Process exited
        try:
            pid, status = os.waitpid(terminal.pid, os.WNOHANG)
            if pid > 0:
                terminal.exit_code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -1
        except (OSError, ChildProcessError):
            pass
        terminal.closed = True

    def _reader_loop_windows(self, terminal: Terminal) -> None:
        """Read from ConPTY output pipe."""
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

        handle = msvcrt.get_osfhandle(terminal.conpty_pipe_out)

        while not terminal.closed:
            try:
                # Use ReadFile with overlapped I/O or just blocking read
                buffer = ctypes.create_string_buffer(4096)
                bytes_read = wintypes.DWORD()
                success = kernel32.ReadFile(
                    handle, buffer, 4096, ctypes.byref(bytes_read), None
                )
                if not success or bytes_read.value == 0:
                    break
                data = buffer.raw[:bytes_read.value]
                terminal.output_queue.put(data)
            except (OSError, ValueError):
                break

        terminal.closed = True

    def _reader_loop_windows_fallback(self, terminal: Terminal) -> None:
        """Read from subprocess stdout."""
        proc = terminal.process
        if not proc or not proc.stdout:
            return

        while not terminal.closed:
            try:
                data = proc.stdout.read(4096)
                if not data:
                    break
                if isinstance(data, str):
                    data = data.encode('utf-8', errors='replace')
                terminal.output_queue.put(data)
            except (OSError, ValueError):
                break

        # Get exit code
        try:
            terminal.exit_code = proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass
        terminal.closed = True

    def _writer_loop_windows(self, terminal: Terminal) -> None:
        """Write to ConPTY input pipe (not used - client writes directly)."""
        pass

    def _writer_loop_windows_fallback(self, terminal: Terminal) -> None:
        """Write to subprocess stdin (not used - client writes directly)."""
        pass

    def _quote_arg(self, arg: str) -> str:
        """Quote argument for Windows command line."""
        if not arg or any(c in arg for c in ' \t"'):
            return '"' + arg.replace('"', '""') + '"'
        return arg

    def _make_env_block(self, env: Dict[str, str]) -> str:
        """Create environment block for Windows CreateProcessW."""
        parts = []
        for k, v in env.items():
            parts.append(f"{k}={v}")
        return "\0".join(parts) + "\0\0"

    def get(self, term_id: str) -> Optional[Terminal]:
        """Get terminal by ID."""
        with self._lock:
            return self._terminals.get(term_id)

    def list(self) -> List[Dict[str, Any]]:
        """List all terminals."""
        with self._lock:
            return [t.to_dict() for t in self._terminals.values()]

    def resize(self, term_id: str, cols: int, rows: int) -> bool:
        """Resize terminal."""
        terminal = self.get(term_id)
        if not terminal or terminal.closed:
            return False

        terminal.size.cols = cols
        terminal.size.rows = rows

        if IS_WINDOWS and terminal.conpty_handle:
            self._resize_windows_conpty(terminal)
        elif terminal.master_fd is not None:
            self._resize_posix_pty(terminal)

        return True

    def _resize_posix_pty(self, terminal: Terminal) -> None:
        """Resize POSIX PTY."""
        if terminal.master_fd is not None:
            winsize = struct.pack("HHHH", terminal.size.rows, terminal.size.cols, 0, 0)
            fcntl.ioctl(terminal.master_fd, termios.TIOCSWINSZ, winsize)
            # Send SIGWINCH to child
            try:
                os.kill(terminal.pid, signal.SIGWINCH)
            except (OSError, ProcessLookupError):
                pass

    def _resize_windows_conpty(self, terminal: Terminal) -> None:
        """Resize Windows ConPTY."""
        try:
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

            class COORD(ctypes.Structure):
                _fields_ = [("X", ctypes.c_short), ("Y", ctypes.c_short)]

            ResizePseudoConsole = kernel32.ResizePseudoConsole
            ResizePseudoConsole.argtypes = [wintypes.HANDLE, COORD]
            ResizePseudoConsole.restype = wintypes.HRESULT

            size = COORD(terminal.size.cols, terminal.size.rows)
            ResizePseudoConsole(terminal.conpty_handle, size)
        except Exception:
            pass

    def write(self, term_id: str, data: bytes) -> bool:
        """Write data to terminal."""
        terminal = self.get(term_id)
        if not terminal or terminal.closed:
            return False

        if IS_WINDOWS:
            return self._write_windows(terminal, data)
        else:
            return self._write_posix(terminal, data)

    def _write_posix(self, terminal: Terminal, data: bytes) -> bool:
        """Write to POSIX PTY."""
        if terminal.master_fd is not None:
            try:
                os.write(terminal.master_fd, data)
                return True
            except OSError:
                return False
        return False

    def _write_windows(self, terminal: Terminal, data: bytes) -> bool:
        """Write to Windows ConPTY."""
        if terminal.conpty_pipe_in is not None:
            try:
                kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
                handle = msvcrt.get_osfhandle(terminal.conpty_pipe_in)
                written = wintypes.DWORD()
                kernel32.WriteFile(handle, data, len(data), ctypes.byref(written), None)
                return True
            except (OSError, ValueError):
                return False
        elif terminal.process and terminal.process.stdin:
            try:
                terminal.process.stdin.write(data.decode('utf-8', errors='replace'))
                terminal.process.stdin.flush()
                return True
            except (OSError, ValueError):
                return False
        return False

    def close(self, term_id: str) -> bool:
        """Close terminal."""
        terminal = self.get(term_id)
        if not terminal:
            return False

        terminal.closed = True

        if IS_WINDOWS:
            self._close_windows(terminal)
        else:
            self._close_posix(terminal)

        with self._lock:
            self._terminals.pop(term_id, None)

        return True

    def _close_posix(self, terminal: Terminal) -> None:
        """Close POSIX PTY."""
        if terminal.master_fd is not None:
            try:
                os.close(terminal.master_fd)
            except OSError:
                pass
            terminal.master_fd = None

        if terminal.pid > 0:
            try:
                os.kill(terminal.pid, signal.SIGTERM)
                time.sleep(0.1)
                os.kill(terminal.pid, signal.SIGKILL)
            except (OSError, ProcessLookupError):
                pass

    def _close_windows(self, terminal: Terminal) -> None:
        """Close Windows ConPTY."""
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

        if terminal.conpty_handle:
            try:
                ClosePseudoConsole = kernel32.ClosePseudoConsole
                ClosePseudoConsole.argtypes = [wintypes.HANDLE]
                ClosePseudoConsole(terminal.conpty_handle)
            except Exception:
                pass
            terminal.conpty_handle = None

        for fd in (terminal.conpty_pipe_in, terminal.conpty_pipe_out):
            if fd is not None and fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass

        if terminal.process:
            try:
                terminal.process.terminate()
                terminal.process.wait(timeout=1)
            except (subprocess.TimeoutExpired, OSError):
                try:
                    terminal.process.kill()
                except OSError:
                    pass

        if terminal.pid > 0:
            try:
                kernel32.TerminateProcess(kernel32.OpenProcess(1, False, terminal.pid), 1)
            except Exception:
                pass

    def read_output(self, term_id: str, timeout: float = 0.1) -> Optional[bytes]:
        """Read output from terminal."""
        terminal = self.get(term_id)
        if not terminal:
            return None

        try:
            return terminal.output_queue.get(timeout=timeout)
        except Empty:
            return None

    def cleanup_finished(self) -> int:
        """Remove finished terminals."""
        with self._lock:
            finished = [tid for tid, t in self._terminals.items() if t.closed]
            for tid in finished:
                self._terminals.pop(tid, None)
            return len(finished)


# Global terminal manager instance
_terminal_manager: Optional[TerminalManager] = None


def get_terminal_manager() -> TerminalManager:
    """Get or create the global terminal manager."""
    global _terminal_manager
    if _terminal_manager is None:
        _terminal_manager = TerminalManager()
    return _terminal_manager


def reset_terminal_manager_for_tests() -> TerminalManager:
    """Reset terminal manager for testing."""
    global _terminal_manager
    if _terminal_manager:
        # Close all terminals
        for term in list(_terminal_manager._terminals.values()):
            _terminal_manager.close(term.id)
    _terminal_manager = TerminalManager()
    return _terminal_manager