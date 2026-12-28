# All callers hold the admission election while inspecting or updating path
# locks. The locks themselves outlive the election and follow kernel fd lifetime.
use strict;
use warnings;
use Fcntl qw(:flock :DEFAULT SEEK_SET);
use Digest::SHA qw(sha256_hex);

sub try_lock {
    my ($fd, $mode) = @_;
    return 1 if flock($fd, $mode);
    return 0 if $!{EWOULDBLOCK} || $!{EAGAIN};
    die "capture ownership flock: $!\n";
}

# Called only while holding this path lock exclusively under the election.
# Empty legacy files and incomplete or mismatched records need offline cleanup:
# their hashes alone cannot tell us whether the original root still exists.
sub removed_root {
    my ($fd, $key) = @_;
    my @info = stat($fd);
    return 0 unless -f $fd && @info && $info[7] <= 65_536;
    seek($fd, 0, SEEK_SET) or return 0;
    my $size = sysread($fd, my $record, 65_537);
    return 0 unless defined($size) && $size == $info[7];
    $record =~ /\Aghostjack-root-v1\n(\/[^\0]*)\z/s or return 0;
    my $root = $1;
    return 0 unless sha256_hex($root) . '.ghostjack-lock' eq $key;
    return 0 if stat($root);
    return $!{ENOENT} || $!{ENOTDIR};
}

# A separate locked registration identifies an indexed owner even if an older
# bridge later acquires a crashed owner's path lock. The path and volume flocks
# stay exclusive. chdir follows the open directory's current physical parents.
sub inspect_owner {
    my ($registration, $dev, $ino) = @_;
    my $fd;
    unless (sysopen($fd, $registration, O_RDWR | O_NOFOLLOW)) {
        return 1 if $!{ENOENT};
        die "open capture registration: $!\n";
    }
    return 1 if try_lock($fd, LOCK_EX | LOCK_NB);
    my $size = sysread($fd, my $record, 256);
    die "read capture owner: $!\n" unless defined $size;
    $record =~ m{\A(/proc/\d+/fd/\d+|/\.vol/\d+/\d+) (\d+) (\d+)\n\z}
        or return 1;
    my ($root, $owner_dev, $owner_ino) = ($1, $2, $3);
    chdir($root) or return 1;
    my @here = stat('.');
    return 1 unless @here && $here[0] == $owner_dev && $here[1] == $owner_ino;
    return 0 if $here[3] == 0;  # unlinked root awaiting fresh admission
    while (1) {
        exit 72 if $here[0] == $dev && $here[1] == $ino;
        chdir('..') or die "cannot inspect capture owner's parent: $!\n";
        my @parent = stat('.');
        die "cannot inspect capture owner's parent: $!\n" unless @parent;
        return 0 if $here[0] == $parent[0] && $here[1] == $parent[1];
        @here = @parent;
    }
}

my ($action, @args) = @ARGV;
# Read-only mode: fd 3 may be a read-only probe of a marker in a read-only
# parent. flock needs no write access.
open(my $lock, '<&=3') or die "open capture lock: $!\n";
# 'probe' takes a shared lock, so it conflicts only with exclusive owners and
# never with another probe.
my %modes = (try => LOCK_EX | LOCK_NB, probe => LOCK_SH | LOCK_NB, register => LOCK_EX | LOCK_NB);
exit 73 unless try_lock($lock, $modes{$action} // die "unknown action: $action\n");
if ($action eq 'register') {
    # fd 3 is the volume lock. fd 4 holds the registration for this generation.
    my ($locks, $own_key, $root, $dev, $ino) = @args;
    opendir(my $dir, $locks) or die "open capture owner index: $!\n";
    my @keys;
    while (1) {
        $! = 0;
        my $key = readdir($dir);
        die "read capture owner index: $!\n" if !defined($key) && $!;
        last unless defined $key;
        push @keys, $key if $key =~ /\A[0-9a-f]{64}\.ghostjack-lock\z/ && $key ne $own_key;
    }
    closedir($dir) or die "close capture owner index: $!\n";
    # Finish enumeration before pruning entries from this same directory.
    my $legacy = 0;
    my $removed = 0;
    for my $key (@keys) {
        my $file = "$locks/$key";
        sysopen(my $fd, $file, O_RDWR | O_NOFOLLOW) or die "open capture owner: $!\n";
        if (try_lock($fd, LOCK_EX | LOCK_NB)) {
            # Retire indexed pairs as before. Reuse this walk for a bounded
            # cleanup of unregistered locks whose recorded roots are gone.
            # Keep the exclusive flock until after unlink, so a held lock is
            # never removed. The election excludes new admissions throughout.
            unless (unlink("$file.owner")) {
                die "retire capture registration: $!\n" unless $!{ENOENT};
                next unless $removed < 16 && removed_root($fd, $key);
                $removed++;
            }
            unlink($file) or die "retire capture owner: $!\n";
        } else {
            $legacy |= inspect_owner("$file.owner", $dev, $ino);
        }
    }
    open(my $registration, '+<&=4') or die "open capture registration: $!\n";
    exit 73 unless try_lock($registration, LOCK_EX | LOCK_NB);
    seek($registration, 0, SEEK_SET) && truncate($registration, 0)
        or die "reset capture registration: $!\n";
    print {$registration} "$root $dev $ino\n" or die "write capture registration: $!\n";
    close($registration) or die "close capture registration: $!\n";
    exit($legacy ? 74 : 0);
}
